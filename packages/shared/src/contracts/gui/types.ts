import { Schema } from 'effect';

import { agentSessionInteractionOriginSchema } from '../agent-sessions/types.js';
import { nonEmptyString, nonNegativeInteger, positiveInteger } from '../scalars.js';
import {
  agentHarnessSchema,
  composerOptionIdSchema,
  composerOptionKeySchema,
} from '../surfaces/types.js';

export const guiAttachmentMimeTypeSchema = Schema.Literals([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const guiAttachmentAllowedMediaTypes = guiAttachmentMimeTypeSchema.literals;
export const guiAttachmentMaxBytes = 10_485_760;

export const guiArtifactMaxBytes = 5_242_880;
export const guiArtifactProbeMaxCandidates = 64;

export const guiModifierSchema = Schema.Struct({
  name: Schema.String,
});

export const guiSkillSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  argumentHint: Schema.optionalKey(Schema.String),
});

export const modelCapabilitySchema = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  description: Schema.optional(Schema.String),
  supportedEfforts: Schema.Array(Schema.String),
  defaultEffort: Schema.optional(Schema.NullOr(Schema.String)),
  supportsImages: Schema.Boolean,
});

export const composerOptionToneSchema = Schema.Literals(['safe', 'caution', 'danger', 'neutral']);
export const composerOptionAppliesSchema = Schema.Literals(['now', 'next-turn', 'relaunch']);

export const composerOptionSchema = Schema.Struct({
  id: composerOptionIdSchema,
  label: Schema.String,
  description: Schema.String,
  tone: composerOptionToneSchema,
  applies: composerOptionAppliesSchema,
  isHarnessDefault: Schema.Boolean,
  available: Schema.Boolean,
  disabledReason: Schema.NullOr(Schema.String),
});

export const composerOptionGroupSchema = Schema.Struct({
  key: composerOptionKeySchema,
  widget: Schema.Literals(['picker']),
  label: Schema.String,
  options: Schema.Array(composerOptionSchema),
  applies: composerOptionAppliesSchema,
  rememberLastUsed: Schema.Boolean,
});

export const planCapabilitySchema = Schema.Struct({
  supported: Schema.Boolean,
  applies: Schema.Literals(['now', 'next-turn']),
});

export const rewindCapabilitySchema = Schema.Struct({
  conversation: Schema.Boolean,
  files: Schema.Boolean,
});

export const compactCapabilitySchema = Schema.Struct({
  supported: Schema.Boolean,
  supportsInstructions: Schema.Boolean,
});

export const harnessCapabilitiesSchema = Schema.Struct({
  harness: agentHarnessSchema,
  protocolLabel: Schema.String,
  models: Schema.Array(modelCapabilitySchema),
  optionGroups: Schema.Array(composerOptionGroupSchema),
  plan: planCapabilitySchema,
  rewind: Schema.optional(rewindCapabilitySchema),
  compact: Schema.optional(compactCapabilitySchema),
  supportsSteer: Schema.Boolean,
  supportsInterrupt: Schema.Boolean,
  supportsImages: Schema.Boolean,
  supportsResume: Schema.Boolean,
  skills: Schema.Array(guiSkillSchema),
  updatedAt: Schema.String,
});

export const sessionSettingsSchema = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  options: Schema.Record(composerOptionKeySchema, composerOptionIdSchema),
  effectiveOptions: Schema.Record(composerOptionKeySchema, composerOptionIdSchema),
  pendingOptions: Schema.Record(composerOptionKeySchema, composerOptionIdSchema),
  plan: Schema.Boolean,
  pendingPlan: Schema.NullOr(Schema.Boolean),
});

export const contextGroupKindSchema = Schema.Literals([
  'system',
  'tools',
  'memory',
  'conversation',
  'summary',
  'fixed',
  'other',
]);

export const contextGroupSchema = Schema.Struct({
  kind: contextGroupKindSchema,
  tokens: Schema.Number,
});

export const contextGroupsSchema = Schema.Struct({
  items: Schema.Array(contextGroupSchema),
  estimated: Schema.Boolean,
});

export const sessionContextUsageSchema = Schema.Struct({
  usedTokens: Schema.NullOr(Schema.Number),
  estimated: Schema.Boolean,
  maxTokens: Schema.Number,
  percentage: Schema.NullOr(Schema.Number),
  groups: Schema.NullOr(contextGroupsSchema),
  autoCompactAtTokens: Schema.NullOr(Schema.Number),
  mayCompactSooner: Schema.Boolean,
  inputTokens: Schema.NullOr(Schema.Number),
  cachedTokens: Schema.NullOr(Schema.Number),
  outputTokens: Schema.NullOr(Schema.Number),
});

/**
 * Tokens the whole session has spent, for harnesses that report a session total. `input` leaves out
 * cache reads (`cached`) and includes cache writes, so everything read in is `input + cached`.
 */
export const sessionTokensSchema = Schema.Struct({
  input: Schema.Number,
  cached: Schema.Number,
  output: Schema.Number,
});

export const attachmentRefSchema = Schema.Struct({
  id: Schema.String,
  filename: Schema.String,
  mimeType: guiAttachmentMimeTypeSchema,
  byteSize: nonNegativeInteger,
  previewUrl: Schema.String,
});

export const promptDeliveryModeSchema = Schema.Literals(['send', 'steer', 'queue']);
export const toolCategorySchema = Schema.Literals(['explore', 'skill', 'write', 'cmd']);

export const toolResultDetailSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('diff'),
    label: Schema.String,
    path: Schema.String,
    before: Schema.optional(Schema.String),
    after: Schema.optional(Schema.String),
    unified: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal('command'),
    label: Schema.String,
    command: Schema.String,
    cwd: Schema.optional(Schema.String),
    exitCode: Schema.NullOr(Schema.Number),
    stdout: Schema.optional(Schema.String),
    stderr: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal('output'),
    label: Schema.String,
    text: Schema.String,
  }),
]);

export const liveSdkTurnOutcomeSchema = Schema.Literals([
  'success',
  'usage_limit',
  'api_error',
  'interrupted',
  'error',
]);

export const checklistStepStateSchema = Schema.Literals([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed',
]);

export const checklistStepSchema = Schema.Struct({
  state: checklistStepStateSchema,
  title: Schema.String,
});

export const contextSizeSchema = Schema.Struct({
  tokens: Schema.Number,
  estimated: Schema.Boolean,
  groups: Schema.NullOr(Schema.Array(contextGroupSchema)),
});

export const compactionTriggerSchema = Schema.Literals(['manual', 'auto']);

export const compactionEntrySchema = Schema.Struct({
  _tag: Schema.Literal('compaction'),
  parentToolUseId: Schema.Null,
  id: Schema.String,
  trigger: Schema.NullOr(compactionTriggerSchema),
  before: Schema.NullOr(contextSizeSchema),
  after: Schema.NullOr(contextSizeSchema),
  durationMs: Schema.NullOr(Schema.Number),
  instructions: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.Number),
});

export const liveSdkEntrySchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal('prompt'),
    parentToolUseId: Schema.NullOr(Schema.String),
    text: Schema.String,
    isMeta: Schema.Boolean,
    id: Schema.optional(Schema.String),
    modifiers: Schema.optional(Schema.Array(guiModifierSchema)),
    delivery: Schema.optional(promptDeliveryModeSchema),
    attachments: Schema.optional(Schema.Array(attachmentRefSchema)),
    skippedPrompt: Schema.optional(Schema.Boolean),
    createdAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal('text'),
    parentToolUseId: Schema.NullOr(Schema.String),
    text: Schema.String,
    createdAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal('toolCall'),
    parentToolUseId: Schema.NullOr(Schema.String),
    toolUseId: Schema.String,
    name: Schema.String,
    input: Schema.String,
    truncated: Schema.Boolean,
    category: Schema.optional(toolCategorySchema),
    summary: Schema.optional(Schema.String),
    startedAt: Schema.optional(Schema.Number),
    spawnId: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    _tag: Schema.Literal('toolResult'),
    parentToolUseId: Schema.NullOr(Schema.String),
    toolUseId: Schema.String,
    content: Schema.String,
    truncated: Schema.Boolean,
    isError: Schema.Boolean,
    detail: Schema.optional(toolResultDetailSchema),
    finishedAt: Schema.optional(Schema.Number),
    /** The harness's own measurement of the run. It wins over the span between the two timestamps. */
    durationMs: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal('thinking'),
    parentToolUseId: Schema.NullOr(Schema.String),
    summary: Schema.String,
    startedAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal('status'),
    parentToolUseId: Schema.NullOr(Schema.String),
    text: Schema.String,
    createdAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal('checklist'),
    parentToolUseId: Schema.NullOr(Schema.String),
    steps: Schema.Array(checklistStepSchema),
    /** Optional harness explanation (e.g. Codex `turn/plan/updated`), preserved for Fluidcast projection. */
    explanation: Schema.optional(Schema.String),
    createdAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal('turnEnd'),
    parentToolUseId: Schema.NullOr(Schema.String),
    outcome: liveSdkTurnOutcomeSchema,
    message: Schema.optional(Schema.String),
    resetsAt: Schema.optional(Schema.NullOr(Schema.Number)),
    createdAt: Schema.optional(Schema.Number),
  }),
  compactionEntrySchema,
]);

export const spawnKindSchema = Schema.Literals(['subagent', 'workflow', 'shell']);
export const spawnStatusSchema = Schema.Literals(['running', 'completed', 'failed', 'stopped']);
export const workflowViewTabSchema = Schema.Literals(['ledger', 'timeline', 'script']);

export const workflowAgentRecordSchema = Schema.Struct({
  index: nonNegativeInteger,
  agentId: Schema.NullOr(Schema.String),
  label: Schema.String,
  phaseIndex: nonNegativeInteger,
  phaseTitle: Schema.String,
  model: Schema.NullOr(Schema.String),
  state: Schema.Literals(['queued', 'running', 'completed', 'failed']),
  queuedAt: Schema.NullOr(Schema.Number),
  startedAt: Schema.NullOr(Schema.Number),
  lastProgressAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
  durationMs: Schema.NullOr(Schema.Number),
  tokens: Schema.NullOr(Schema.Number),
  toolCalls: Schema.NullOr(Schema.Number),
  promptPreview: Schema.NullOr(Schema.String),
  resultPreview: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  canDrillDown: Schema.Boolean,
});

export const workflowPhaseRecordSchema = Schema.Struct({
  index: nonNegativeInteger,
  title: Schema.String,
  kind: Schema.NullOr(Schema.String),
});

/**
 * One stretch of a background job's work. A job sent back to work after it stopped has
 * several, so the time in between is never counted as work.
 *
 * Every time is the harness's own record or something Isagi watched happen, never the moment Isagi
 * read a record; `null` means nothing recorded it. `endUnknown` is a stretch that is over with no
 * record of when: `lastSeenAt` is the last sign of work, if any, so its length is only a minimum.
 */
export const jobStretchSchema = Schema.Union([
  Schema.Struct({
    state: Schema.Literal('running'),
    startedAt: Schema.NullOr(Schema.Number),
  }),
  Schema.Struct({
    state: Schema.Literal('ended'),
    startedAt: Schema.NullOr(Schema.Number),
    endedAt: Schema.Number,
  }),
  Schema.Struct({
    state: Schema.Literal('endUnknown'),
    startedAt: Schema.NullOr(Schema.Number),
    lastSeenAt: Schema.NullOr(Schema.Number),
  }),
]);

/** A dynamic workflow's content. Its status and times are its spawn's, the only place they live. */
export const dynamicWorkflowStateSchema = Schema.Struct({
  runId: Schema.String,
  taskId: Schema.NullOr(Schema.String),
  workflowName: Schema.String,
  tabs: Schema.Array(workflowViewTabSchema),
  script: Schema.NullOr(Schema.String),
  scriptLanguage: Schema.Literals(['javascript', 'python', 'text']),
  phases: Schema.Array(workflowPhaseRecordSchema),
  agents: Schema.Array(workflowAgentRecordSchema),
  totalTokens: Schema.NullOr(Schema.Number),
  totalToolCalls: Schema.NullOr(Schema.Number),
  summary: Schema.NullOr(Schema.String),
});

export const spawnRecordSchema = Schema.Struct({
  id: Schema.String,
  kind: spawnKindSchema,
  title: Schema.String,
  subtitle: Schema.NullOr(Schema.String),
  status: spawnStatusSchema,
  parentToolUseId: Schema.NullOr(Schema.String),
  /** Tool call id that launched this spawn when promoted dynamically (e.g. background shell). */
  toolUseId: Schema.optional(Schema.String),
  /** Oldest first; the last one is `running` exactly while `status` is. */
  stretches: Schema.Array(jobStretchSchema),
  canReply: Schema.Boolean,
  canStop: Schema.Boolean,
  outputTail: Schema.optional(Schema.String),
  command: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  effort: Schema.optional(Schema.NullOr(Schema.String)),
  prompt: Schema.optional(Schema.NullOr(Schema.String)),
  entries: Schema.optional(Schema.Array(liveSdkEntrySchema)),
  workflow: Schema.optional(dynamicWorkflowStateSchema),
});

export const approvalOptionSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(['allow_once', 'allow_always', 'deny']),
  shortcutDigit: Schema.Literals([1, 2, 3]),
});

export const questionOptionSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.NullOr(Schema.String),
  recommended: Schema.Boolean,
});

export const questionVisibilityConditionSchema = Schema.Struct({
  questionId: Schema.String,
  op: Schema.Literals(['eq', 'neq']),
  value: Schema.String,
});

export const questionItemSchema = Schema.Struct({
  id: Schema.String,
  tabLabel: Schema.String,
  question: Schema.String,
  multiSelect: Schema.Boolean,
  allowCustomAnswer: Schema.Boolean,
  isSecret: Schema.Boolean,
  options: Schema.Array(questionOptionSchema),
  /** Renders a multiline `<textarea>` when `options` is empty (e.g. Pi `editor`). */
  multiline: Schema.optional(Schema.Boolean),
  /** Marks a question optional/empty-capable: satisfies Submit when untouched, and on 0-option fields preserves explicit `[""]`. */
  allowEmpty: Schema.optional(Schema.Boolean),
  /** Optional input placeholder overriding the generic free-text placeholder. */
  placeholder: Schema.optional(Schema.NullOr(Schema.String)),
  /** Optional prefilled value for 0-option free-text inputs (e.g. Pi `editor` prefill, OpenCode defaults). */
  defaultValue: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * Shows the question only while every condition holds against earlier answers (AND). Absent = always visible.
   * `value` uses the answer encoding of the referenced question: option id (single-select), `'true'`/`'false'`
   * (yes/no), `String(n)` (numbers). For a multi-select reference, `eq` holds only when the selection is exactly `[value]`.
   */
  visibleWhen: Schema.optional(Schema.Array(questionVisibilityConditionSchema)),
});

export const planDocumentSchema = Schema.Struct({
  title: Schema.String,
  markdown: Schema.String,
  version: positiveInteger,
});

export const approvedPlanSchema = Schema.Struct({
  title: Schema.String,
  markdown: Schema.String,
  version: positiveInteger,
  nativeSessionId: Schema.String,
  buildMode: composerOptionIdSchema,
  approvedAt: Schema.Number,
});

export const pendingInteractionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('approval'),
    requestId: Schema.String,
    toolName: Schema.String,
    title: Schema.String,
    command: Schema.NullOr(Schema.String),
    cwd: Schema.NullOr(Schema.String),
    detail: Schema.NullOr(Schema.String),
    options: Schema.Array(approvalOptionSchema),
    requestedAt: Schema.Number,
    agentName: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal('question'),
    requestId: Schema.String,
    toolUseId: Schema.optional(Schema.NullOr(Schema.String)),
    title: Schema.String,
    questions: Schema.Array(questionItemSchema),
    requestedAt: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal('plan'),
    requestId: Schema.String,
    plan: planDocumentSchema,
    buildModes: Schema.Array(composerOptionIdSchema),
    requestedAt: Schema.Number,
  }),
]);

export const interactionResponseSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('approval'),
    optionId: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal('question'),
    cancelled: Schema.Boolean,
    answers: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literal('plan'),
    decision: Schema.Literal('build'),
    buildMode: composerOptionIdSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal('plan'),
    decision: Schema.Literal('revise'),
    feedback: Schema.String,
  }),
]);

export const interactionKindSchema = Schema.Literals(['approval', 'question', 'plan']);
export const interactionOutcomeSchema = Schema.Literals([
  'answered',
  'approved',
  'denied',
  'cancelled',
  'skipped',
  'aborted',
  'revised',
]);

/**
 * A note the transcript shows between history entries, kept by the runtime so a reconnect's
 * `Snapshot` and a relaunched session (after a controller switch or a runtime restart) show what
 * the user saw live. `anchor` is the number of `history` entries it follows. A relaunched session
 * re-places the notes of its native session against the restored history, so there `anchor` is
 * best effort: a note whose entry the restored history no longer has follows the note before it.
 */
export const transcriptMarkerSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('interactionResolved'),
    id: Schema.String,
    anchor: nonNegativeInteger,
    interaction: interactionKindSchema,
    outcome: interactionOutcomeSchema,
    summary: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal('planApproved'),
    id: Schema.String,
    anchor: nonNegativeInteger,
    plan: approvedPlanSchema,
  }),
]);

/**
 * Optional per-kind breakdown of running background tasks published by harnesses that can
 * distinguish them. Extensible: future harnesses may add new kinds while harnesses that do not
 * distinguish omit `byKind` and publish only the total `count`.
 */
export const backgroundTaskBreakdownSchema = Schema.Struct({
  shell: Schema.optional(nonNegativeInteger),
  subagent: Schema.optional(nonNegativeInteger),
  workflow: Schema.optional(nonNegativeInteger),
});
export type BackgroundTaskBreakdownWire = typeof backgroundTaskBreakdownSchema.Type;

export const queuedPromptSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.optional(Schema.Literals(['prompt', 'compact'])),
  prompt: Schema.String,
  modifiers: Schema.Array(guiModifierSchema),
  attachments: Schema.Array(attachmentRefSchema),
  queuedAt: Schema.Number,
});

export const artifactSourceSchema = Schema.Literals(['file', 'url']);
export const artifactFormatSchema = Schema.Literals(['markdown', 'html']);
export const artifactUnreadableReasonSchema = Schema.Literals([
  'unsupported_format',
  'read_failed',
  'fetch_failed',
  'timeout',
]);

export const artifactDescriptorSchema = Schema.Struct({
  key: nonEmptyString,
  source: artifactSourceSchema,
  format: artifactFormatSchema,
  name: nonEmptyString,
  displayPath: Schema.String,
  location: nonEmptyString,
  openedAt: Schema.optional(Schema.Number),
});

export const swarmStatusSchema = Schema.Literals(['live', 'idle', 'finished', 'stopped']);
export const swarmMemberRoleSchema = Schema.Literals(['agent', 'monitor', 'narrator']);
export const swarmMemberStateSchema = Schema.Literals(['working', 'waiting', 'removed']);

export const swarmMemberSchema = Schema.Struct({
  name: Schema.String,
  conversationId: Schema.String,
  role: swarmMemberRoleSchema,
  job: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  state: swarmMemberStateSchema,
  startedAt: Schema.NullOr(Schema.Number),
  /** `seq` of the board message that briefed this member; `null` when none names it. */
  briefSeq: Schema.NullOr(nonNegativeInteger),
  /** When the current stretch of work began; `null` unless `working`, or before any timed step. */
  workingSince: Schema.NullOr(Schema.Number),
});

export const swarmMessageSchema = Schema.Struct({
  seq: nonNegativeInteger,
  author: Schema.String,
  text: Schema.String,
  at: Schema.Number,
});

export const swarmSummarySchema = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  anchorToolUseId: Schema.NullOr(Schema.String),
  status: swarmStatusSchema,
  working: Schema.Boolean,
  /**
   * From the first board message to the end of the agents' work. The coordinator is the chat's main
   * agent, so its own turns do not extend it.
   */
  span: jobStretchSchema,
  members: Schema.Array(swarmMemberSchema),
});

export const swarmSchema = Schema.Struct({
  ...swarmSummarySchema.fields,
  messages: Schema.Array(swarmMessageSchema),
});

export const liveSdkSnapshotSchema = Schema.Struct({
  _tag: Schema.Literal('Snapshot'),
  sessionId: Schema.NullOr(Schema.String),
  busy: Schema.Boolean,
  backgroundTasks: nonNegativeInteger,
  backgroundTasksByKind: Schema.optional(backgroundTaskBreakdownSchema),
  backgroundTasksStartedAt: Schema.optional(Schema.NullOr(Schema.Number)),
  history: Schema.Array(liveSdkEntrySchema),
  queuedPrompts: Schema.optional(Schema.Array(queuedPromptSchema)),
  capabilities: harnessCapabilitiesSchema,
  settings: sessionSettingsSchema,
  context: Schema.NullOr(sessionContextUsageSchema),
  spawns: Schema.Array(spawnRecordSchema),
  activeInteraction: Schema.NullOr(pendingInteractionSchema),
  waitingInteractions: Schema.optional(nonNegativeInteger),
  swarm: Schema.optional(Schema.NullOr(swarmSchema)),
  lastOutcome: Schema.NullOr(liveSdkTurnOutcomeSchema),
  lastError: Schema.NullOr(Schema.Struct({ code: Schema.String, diagnostic: Schema.String })),
  usageLimitResetsAt: Schema.NullOr(Schema.Number),
  sessionCostUsd: Schema.NullOr(Schema.Number),
  sessionTokens: Schema.optional(Schema.NullOr(sessionTokensSchema)),
  cacheHitRate: Schema.NullOr(Schema.Number),
  thinkingStartedAt: Schema.NullOr(Schema.Number),
  compactingStartedAt: Schema.optional(Schema.NullOr(Schema.Number)),
  /** `manual` when Isagi asked for the running compaction; `null` when nothing proves who did. */
  compactingTrigger: Schema.optional(Schema.NullOr(compactionTriggerSchema)),
  compactingInstructions: Schema.optional(Schema.NullOr(Schema.String)),
  threadThinkingStartedAt: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  approvedPlan: Schema.NullOr(approvedPlanSchema),
  openedArtifacts: Schema.optional(Schema.Array(artifactDescriptorSchema)),
  markers: Schema.Array(transcriptMarkerSchema),
});

export const liveSdkEventSchema = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal('Entry'), entry: liveSdkEntrySchema }),
  Schema.Struct({ _tag: Schema.Literal('Consumed'), ids: Schema.Array(Schema.String) }),
  Schema.Struct({ _tag: Schema.Literal('Settled') }),
  Schema.Struct({
    _tag: Schema.Literal('BackgroundTasks'),
    count: nonNegativeInteger,
    byKind: Schema.optional(backgroundTaskBreakdownSchema),
    startedAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({ _tag: Schema.Literal('SessionStarted'), sessionId: Schema.String }),
  Schema.Struct({
    _tag: Schema.Literal('TextDelta'),
    parentToolUseId: Schema.NullOr(Schema.String),
    delta: Schema.String,
  }),
  /**
   * Ephemeral in-flight tool-call preview emitted while arguments stream before execution starts.
   * `input` and `inputDelta` are mutually exclusive alternatives: harnesses that receive full
   * progressive snapshots send `input` (replaces the buffered input), whereas harnesses that
   * receive raw chunks (e.g. Claude `input_json_delta`) send `inputDelta` (appends to it).
   */
  Schema.Struct({
    _tag: Schema.Literal('ToolCallDelta'),
    parentToolUseId: Schema.NullOr(Schema.String),
    toolUseId: Schema.String,
    name: Schema.String,
    category: Schema.optional(toolCategorySchema),
    summary: Schema.optional(Schema.String),
    inputDelta: Schema.optional(Schema.String),
    input: Schema.optional(Schema.String),
    startedAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal('ToolOutputDelta'),
    toolUseId: Schema.String,
    stream: Schema.Literals(['stdout', 'stderr', 'output']),
    delta: Schema.String,
  }),
  Schema.Struct({ _tag: Schema.Literal('SpawnUpserted'), spawn: spawnRecordSchema }),
  Schema.Struct({
    _tag: Schema.Literal('SpawnOutputDelta'),
    spawnId: Schema.String,
    delta: Schema.String,
  }),
  Schema.Struct({
    _tag: Schema.Literal('WorkflowUpdated'),
    spawnId: Schema.String,
    status: spawnStatusSchema,
    stretches: Schema.Array(jobStretchSchema),
    workflow: dynamicWorkflowStateSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal('InteractionRequested'),
    interaction: pendingInteractionSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal('InteractionResolved'),
    requestId: Schema.String,
    kind: interactionKindSchema,
    outcome: interactionOutcomeSchema,
    summary: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    _tag: Schema.Literal('InteractionQueueChanged'),
    waiting: nonNegativeInteger,
  }),
  Schema.Struct({
    _tag: Schema.Literal('SwarmUpdated'),
    swarm: Schema.NullOr(swarmSummarySchema),
  }),
  Schema.Struct({
    _tag: Schema.Literal('SwarmMessages'),
    messages: Schema.Array(swarmMessageSchema),
  }),
  Schema.Struct({
    _tag: Schema.Literal('ContextUpdated'),
    context: sessionContextUsageSchema,
    sessionCostUsd: Schema.NullOr(Schema.Number),
    sessionTokens: Schema.optional(Schema.NullOr(sessionTokensSchema)),
    cacheHitRate: Schema.NullOr(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal('SettingsChanged'),
    settings: sessionSettingsSchema,
    capabilities: Schema.optional(harnessCapabilitiesSchema),
  }),
  Schema.Struct({ _tag: Schema.Literal('PlanApproved'), plan: approvedPlanSchema }),
  Schema.Struct({
    _tag: Schema.Literal('Notice'),
    tone: Schema.Literals(['info', 'warn']),
    code: Schema.String,
    text: Schema.String,
    at: Schema.Number,
  }),
  Schema.Struct({
    _tag: Schema.Literal('CompactionState'),
    compacting: Schema.Boolean,
    startedAt: Schema.optional(Schema.Number),
    /** `manual` when Isagi asked for this run; `null` when nothing proves who did. */
    trigger: Schema.optional(Schema.NullOr(compactionTriggerSchema)),
    instructions: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    _tag: Schema.Literal('CompactionUpdated'),
    compaction: compactionEntrySchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal('QueuedPromptsChanged'),
    queuedPrompts: Schema.Array(queuedPromptSchema),
  }),
  Schema.Struct({
    _tag: Schema.Literal('OpenedArtifactsChanged'),
    artifacts: Schema.Array(artifactDescriptorSchema),
  }),
  Schema.Struct({
    _tag: Schema.Literal('SessionFaulted'),
    code: Schema.String,
    diagnostic: Schema.String,
  }),
]);

export const liveSdkObservationSchema = Schema.Union([liveSdkSnapshotSchema, liveSdkEventSchema]);

// ---- Route params, query, inputs, outputs ----

export const guiInteractionRouteParamsSchema = Schema.Struct({
  agentSessionId: positiveInteger,
  requestId: nonEmptyString,
});

export const guiSpawnRouteParamsSchema = Schema.Struct({
  agentSessionId: positiveInteger,
  spawnId: nonEmptyString,
});

export const guiWorkflowAgentRouteParamsSchema = Schema.Struct({
  agentSessionId: positiveInteger,
  spawnId: nonEmptyString,
  agentId: nonEmptyString,
});

export const guiAttachmentRouteParamsSchema = Schema.Struct({
  agentSessionId: positiveInteger,
  attachmentId: nonEmptyString,
});

export const guiQueuedPromptRouteParamsSchema = Schema.Struct({
  agentSessionId: positiveInteger,
  promptId: nonEmptyString,
});

export const guiUploadAttachmentQuerySchema = Schema.Struct({
  filename: Schema.optional(Schema.String),
});

export const openGuiSessionInputSchema = Schema.Struct({
  relaunchFaulted: Schema.optional(Schema.Boolean),
});

export const resetGuiSessionInputSchema = Schema.Struct({
  executionId: Schema.NullOr(Schema.String),
});

export const openGuiSessionOutputSchema = Schema.Struct({
  executionId: Schema.String,
  generation: nonNegativeInteger,
});

export const sendGuiMessageInputSchema = Schema.Struct({
  id: nonEmptyString,
  prompt: Schema.String,
  modifiers: Schema.Array(guiModifierSchema),
  attachmentIds: Schema.optional(Schema.Array(nonEmptyString)),
  delivery: promptDeliveryModeSchema,
  skipActivePrompt: Schema.optional(Schema.Boolean),
});

export const sendGuiMessageOutputSchema = Schema.Struct({
  id: Schema.String,
  acceptedAt: Schema.String,
});

export const updateQueuedPromptInputSchema = Schema.Struct({
  prompt: Schema.String,
});

export const updateQueuedPromptOutputSchema = Schema.Struct({
  id: Schema.String,
  updatedAt: Schema.String,
});

export const deleteQueuedPromptOutputSchema = Schema.Struct({
  id: Schema.String,
  deletedAt: Schema.String,
});

export const sendNextQueuedPromptOutputSchema = Schema.Struct({
  id: Schema.String,
  dispatchedAt: Schema.String,
});

export const interruptGuiSessionOutputSchema = Schema.Struct({
  interruptedAt: Schema.String,
});

export const guiCompactRefusalReasonSchema = Schema.Literals([
  'unsupported',
  'instructions_unsupported',
  'empty_session',
]);

export const compactGuiSessionInputSchema = Schema.Struct({
  id: Schema.optional(nonEmptyString),
  instructions: Schema.optional(Schema.String),
});

export const compactGuiSessionOutputSchema = Schema.Struct({
  id: Schema.String,
  acceptedAt: Schema.String,
  queued: Schema.Boolean,
});

export const respondGuiInteractionOutputSchema = Schema.Struct({
  resolvedAt: Schema.String,
});

export const updateGuiSettingsInputSchema = Schema.Struct({
  model: Schema.optional(nonEmptyString),
  effort: Schema.optional(Schema.NullOr(Schema.String)),
  options: Schema.optional(Schema.Record(composerOptionKeySchema, composerOptionIdSchema)),
  plan: Schema.optional(Schema.Boolean),
});

export const updateGuiSettingsOutputSchema = Schema.Struct({
  settings: sessionSettingsSchema,
});

export const messageGuiSubagentInputSchema = Schema.Struct({
  text: nonEmptyString,
});

export const messageGuiSubagentOutputSchema = Schema.Struct({
  sentAt: Schema.String,
});

export const stopGuiSpawnOutputSchema = Schema.Struct({
  stoppedAt: Schema.String,
});

export const stopGuiSwarmOutputSchema = Schema.Struct({
  stoppedAt: Schema.String,
});

export const workflowAgentTranscriptOutputSchema = Schema.Struct({
  entries: Schema.Array(liveSdkEntrySchema),
});

export const resumableGuiSessionSchema = Schema.Struct({
  /** Encoded opaque handle passed back verbatim to `gui.resume` (not secret; re-validated against the cwd-scoped listing on resume). */
  token: nonEmptyString,
  title: Schema.String,
  preview: Schema.optional(Schema.String),
  gitBranch: Schema.optional(Schema.String),
  updatedAt: Schema.String,
  messageCount: Schema.optional(Schema.Number),
});

export const listResumableGuiSessionsOutputSchema = Schema.Struct({
  sessions: Schema.Array(resumableGuiSessionSchema),
});

export const resumeGuiSessionInputSchema = Schema.Struct({
  token: nonEmptyString,
  /** The controller this resume request was issued under (ADR 0006). */
  from: agentSessionInteractionOriginSchema,
  /** The GUI execution incarnation the picker was opened under (ADR 0006). */
  executionId: Schema.NullOr(Schema.String),
});

export const resumeGuiSessionOutputSchema = openGuiSessionOutputSchema;

export const guiRewindRefusalReasonSchema = Schema.Literals([
  'unsupported',
  'files_unsupported',
  'busy',
  'invalid_target',
  'legacy_history',
  'ephemeral_session',
  'files_failed',
  'provider_failed',
]);

export const rewindFilesPreviewSchema = Schema.Struct({
  count: nonNegativeInteger,
  insertions: nonNegativeInteger,
  deletions: nonNegativeInteger,
});

export const previewGuiRewindInputSchema = Schema.Struct({
  targetPromptId: nonEmptyString,
});

export const previewGuiRewindOutputSchema = Schema.Struct({
  canRewind: Schema.Boolean,
  /**
   * The earliest prompt this rewind removes. Usually the target itself; earlier when the agent cannot cut right
   * before the target and has to drop unanswered prompts in front of it too.
   */
  firstRemovedPromptId: nonEmptyString,
  filesStatus: Schema.Literals(['checked', 'unknown', 'unsupported']),
  files: Schema.NullOr(rewindFilesPreviewSchema),
});

export const rewindGuiSessionInputSchema = Schema.Struct({
  targetPromptId: nonEmptyString,
  revertFiles: Schema.Boolean,
  executionId: Schema.NullOr(Schema.String),
});

export const rewindGuiSessionOutputSchema = Schema.Struct({
  rewoundAt: Schema.String,
  filesReverted: nonNegativeInteger,
});

export const artifactProbeMatchSchema = Schema.Struct({
  candidate: nonEmptyString,
  artifact: artifactDescriptorSchema,
  /** True when the match is a fallback (e.g. an unreachable loopback URL) rather than a confirmed probe. */
  unconfirmed: Schema.optional(Schema.Boolean),
});

export const probeGuiArtifactsInputSchema = Schema.Struct({
  candidates: Schema.Array(Schema.String).check(Schema.isMaxLength(guiArtifactProbeMaxCandidates)),
});

export const probeGuiArtifactsOutputSchema = Schema.Struct({
  artifacts: Schema.Array(artifactProbeMatchSchema),
});

export const readGuiArtifactInputSchema = Schema.Struct({
  key: nonEmptyString,
  source: artifactSourceSchema,
});

export const readGuiArtifactOutputSchema = Schema.Struct({
  content: Schema.String,
  format: artifactFormatSchema,
  byteSize: nonNegativeInteger,
});

export const openGuiArtifactInputSchema = Schema.Struct({
  artifact: artifactDescriptorSchema,
});

export const openGuiArtifactOutputSchema = Schema.Struct({
  artifacts: Schema.Array(artifactDescriptorSchema),
});

export type GuiAttachmentMimeType = typeof guiAttachmentMimeTypeSchema.Type;
export type GuiModifier = typeof guiModifierSchema.Type;
export type GuiSkill = typeof guiSkillSchema.Type;
export type ModelCapabilityWire = typeof modelCapabilitySchema.Type;
export type ComposerOptionTone = typeof composerOptionToneSchema.Type;
export type ComposerOptionApplies = typeof composerOptionAppliesSchema.Type;
export type ComposerOptionWire = typeof composerOptionSchema.Type;
export type ComposerOptionGroupWire = typeof composerOptionGroupSchema.Type;
export type QuestionVisibilityConditionWire = typeof questionVisibilityConditionSchema.Type;
export type PlanCapabilityWire = typeof planCapabilitySchema.Type;
export type RewindCapabilityWire = typeof rewindCapabilitySchema.Type;
export type CompactCapabilityWire = typeof compactCapabilitySchema.Type;
export type HarnessCapabilitiesWire = typeof harnessCapabilitiesSchema.Type;
export type SessionSettingsWire = typeof sessionSettingsSchema.Type;
export type SessionTokensWire = typeof sessionTokensSchema.Type;
export type SessionContextUsageWire = typeof sessionContextUsageSchema.Type;
export type AttachmentRefWire = typeof attachmentRefSchema.Type;
export type PromptDeliveryModeWire = typeof promptDeliveryModeSchema.Type;
export type ToolCategoryWire = typeof toolCategorySchema.Type;
export type ToolResultDetailWire = typeof toolResultDetailSchema.Type;
export type LiveSdkTurnOutcomeWire = typeof liveSdkTurnOutcomeSchema.Type;
export type ChecklistStepStateWire = typeof checklistStepStateSchema.Type;
export type ChecklistStepWire = typeof checklistStepSchema.Type;
export type ContextGroupKindWire = typeof contextGroupKindSchema.Type;
export type ContextGroupWire = typeof contextGroupSchema.Type;
export type ContextGroupsWire = typeof contextGroupsSchema.Type;
export type ContextSizeWire = typeof contextSizeSchema.Type;
export type CompactionTriggerWire = typeof compactionTriggerSchema.Type;
export type CompactionEntryWire = typeof compactionEntrySchema.Type;
export type LiveSdkEntryWire = typeof liveSdkEntrySchema.Type;
export type SpawnKindWire = typeof spawnKindSchema.Type;
export type SpawnStatusWire = typeof spawnStatusSchema.Type;
export type WorkflowViewTabWire = typeof workflowViewTabSchema.Type;
export type WorkflowAgentRecordWire = typeof workflowAgentRecordSchema.Type;
export type WorkflowPhaseRecordWire = typeof workflowPhaseRecordSchema.Type;
export type DynamicWorkflowStateWire = typeof dynamicWorkflowStateSchema.Type;
export type JobStretchWire = typeof jobStretchSchema.Type;
export type SpawnRecordWire = typeof spawnRecordSchema.Type;
export type ApprovalOptionWire = typeof approvalOptionSchema.Type;
export type QuestionOptionWire = typeof questionOptionSchema.Type;
export type QuestionItemWire = typeof questionItemSchema.Type;
export type PlanDocumentWire = typeof planDocumentSchema.Type;
export type ApprovedPlanWire = typeof approvedPlanSchema.Type;
export type PendingInteractionWire = typeof pendingInteractionSchema.Type;
export type InteractionResponseWire = typeof interactionResponseSchema.Type;
export type InteractionKindWire = typeof interactionKindSchema.Type;
export type InteractionOutcomeWire = typeof interactionOutcomeSchema.Type;
export type TranscriptMarkerWire = typeof transcriptMarkerSchema.Type;
export type QueuedPromptWire = typeof queuedPromptSchema.Type;
export type LiveSdkSnapshotWire = typeof liveSdkSnapshotSchema.Type;
export type LiveSdkEventWire = typeof liveSdkEventSchema.Type;
export type LiveSdkObservationWire = typeof liveSdkObservationSchema.Type;
export type GuiInteractionRouteParams = typeof guiInteractionRouteParamsSchema.Type;
export type GuiSpawnRouteParams = typeof guiSpawnRouteParamsSchema.Type;
export type GuiWorkflowAgentRouteParams = typeof guiWorkflowAgentRouteParamsSchema.Type;
export type GuiAttachmentRouteParams = typeof guiAttachmentRouteParamsSchema.Type;
export type GuiQueuedPromptRouteParams = typeof guiQueuedPromptRouteParamsSchema.Type;
export type GuiUploadAttachmentQuery = typeof guiUploadAttachmentQuerySchema.Type;
export type OpenGuiSessionInput = typeof openGuiSessionInputSchema.Type;
export type ResetGuiSessionInput = typeof resetGuiSessionInputSchema.Type;
export type OpenGuiSessionOutput = typeof openGuiSessionOutputSchema.Type;
export type SendGuiMessageInput = typeof sendGuiMessageInputSchema.Type;
export type SendGuiMessageOutput = typeof sendGuiMessageOutputSchema.Type;
export type UpdateQueuedPromptInput = typeof updateQueuedPromptInputSchema.Type;
export type UpdateQueuedPromptOutput = typeof updateQueuedPromptOutputSchema.Type;
export type DeleteQueuedPromptOutput = typeof deleteQueuedPromptOutputSchema.Type;
export type SendNextQueuedPromptOutput = typeof sendNextQueuedPromptOutputSchema.Type;
export type InterruptGuiSessionOutput = typeof interruptGuiSessionOutputSchema.Type;
export type GuiCompactRefusalReason = typeof guiCompactRefusalReasonSchema.Type;
export type CompactGuiSessionInput = typeof compactGuiSessionInputSchema.Type;
export type CompactGuiSessionOutput = typeof compactGuiSessionOutputSchema.Type;
export type RespondGuiInteractionOutput = typeof respondGuiInteractionOutputSchema.Type;
export type UpdateGuiSettingsInput = typeof updateGuiSettingsInputSchema.Type;
export type UpdateGuiSettingsOutput = typeof updateGuiSettingsOutputSchema.Type;
export type MessageGuiSubagentInput = typeof messageGuiSubagentInputSchema.Type;
export type MessageGuiSubagentOutput = typeof messageGuiSubagentOutputSchema.Type;
export type StopGuiSpawnOutput = typeof stopGuiSpawnOutputSchema.Type;
export type StopGuiSwarmOutput = typeof stopGuiSwarmOutputSchema.Type;
export type SwarmStatusWire = typeof swarmStatusSchema.Type;
export type SwarmMemberRoleWire = typeof swarmMemberRoleSchema.Type;
export type SwarmMemberStateWire = typeof swarmMemberStateSchema.Type;
export type SwarmMemberWire = typeof swarmMemberSchema.Type;
export type SwarmMessageWire = typeof swarmMessageSchema.Type;
export type SwarmSummaryWire = typeof swarmSummarySchema.Type;
export type SwarmWire = typeof swarmSchema.Type;
export type WorkflowAgentTranscriptOutput = typeof workflowAgentTranscriptOutputSchema.Type;
export type ResumableGuiSessionWire = typeof resumableGuiSessionSchema.Type;
export type ListResumableGuiSessionsOutput = typeof listResumableGuiSessionsOutputSchema.Type;
export type ResumeGuiSessionInput = typeof resumeGuiSessionInputSchema.Type;
export type ResumeGuiSessionOutput = typeof resumeGuiSessionOutputSchema.Type;
export type GuiRewindRefusalReason = typeof guiRewindRefusalReasonSchema.Type;
export type RewindFilesPreviewWire = typeof rewindFilesPreviewSchema.Type;
export type PreviewGuiRewindInput = typeof previewGuiRewindInputSchema.Type;
export type PreviewGuiRewindOutput = typeof previewGuiRewindOutputSchema.Type;
export type RewindGuiSessionInput = typeof rewindGuiSessionInputSchema.Type;
export type RewindGuiSessionOutput = typeof rewindGuiSessionOutputSchema.Type;
export type ArtifactSourceWire = typeof artifactSourceSchema.Type;
export type ArtifactFormatWire = typeof artifactFormatSchema.Type;
export type ArtifactUnreadableReason = typeof artifactUnreadableReasonSchema.Type;
export type ArtifactDescriptorWire = typeof artifactDescriptorSchema.Type;
export type ArtifactProbeMatchWire = typeof artifactProbeMatchSchema.Type;
export type ProbeGuiArtifactsInput = typeof probeGuiArtifactsInputSchema.Type;
export type ProbeGuiArtifactsOutput = typeof probeGuiArtifactsOutputSchema.Type;
export type ReadGuiArtifactInput = typeof readGuiArtifactInputSchema.Type;
export type ReadGuiArtifactOutput = typeof readGuiArtifactOutputSchema.Type;
export type OpenGuiArtifactInput = typeof openGuiArtifactInputSchema.Type;
export type OpenGuiArtifactOutput = typeof openGuiArtifactOutputSchema.Type;
