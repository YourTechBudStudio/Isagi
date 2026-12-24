/**
 * The effectful side of a Claude Code SDK session: detached process spawning, query options,
 * `canUseTool` interactive routing (approvals, `AskUserQuestion`, `ExitPlanMode`), and the
 * `runTracker` stream adapter.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';

import type {
  CanUseTool,
  ModelInfo,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  RewindFilesResult,
  SDKControlGetContextUsageResponse,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
  SpawnedProcess,
  SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { type Modifier, modifierName } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Effect, FiberHandle, Queue, Stream } from 'effect';

import {
  type ApprovalOption,
  type ContextGroup,
  type ContextGroupKind,
  type LiveSdkPromptCommand,
  type LiveSdkSourceEvent,
  type ModelCapability,
  type PendingInteraction,
  type QuestionItem,
  type QuestionOption,
  recommendedOptionLabel,
  type ResolvedAttachment,
  scaleContextGroups,
  type SessionContextUsage,
  type SpawnRecord,
} from '../../drivers/sdk/index.js';
import type { ClaudeTaskTracker } from './tasks.js';
import type { TrackedToolCallMeta } from './transcript.js';
import { step, type TrackerInput, type TurnState } from './turn.js';

/** Minimal handle shape expected from `@anthropic-ai/claude-agent-sdk`'s `query()`. */
export interface ClaudeQueryHandle extends AsyncIterable<SDKMessage> {
  readonly close: () => void;
  readonly interrupt?: () => Promise<void>;
  readonly setModel?: (model?: string) => Promise<void>;
  readonly setPermissionMode?: (mode: PermissionMode) => Promise<void>;
  readonly applyFlagSettings?: (settings: { readonly effortLevel?: string }) => Promise<void>;
  readonly stopTask?: (taskId: string) => Promise<void>;
  readonly supportedModels?: () => Promise<Array<ModelInfo>>;
  readonly supportedCommands?: () => Promise<Array<SlashCommand>>;
  readonly getContextUsage?: (opts?: {
    readonly detail?: 'summary' | 'full';
  }) => Promise<SDKControlGetContextUsageResponse>;
  readonly rewindFiles?: (
    userMessageId: string,
    options?: { readonly dryRun?: boolean },
  ) => Promise<RewindFilesResult>;
}

/** What the adapter needs of the SDK's `query`: frames, control methods, and a way to close it. */
export type QueryFunction = (params: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: Options;
}) => ClaudeQueryHandle;

export interface ConnectOptions {
  /**
   * The installed `claude` executable, absolute: the SDK checks that it exists. Required, so the SDK
   * never falls back to its bundled one.
   */
  readonly executable: string;
  readonly permissionMode?: PermissionMode | undefined;
  /** The whole worker environment: the SDK replaces the process environment, never merges. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly canUseTool?: CanUseTool | undefined;
  readonly spawnClaudeCodeProcess?: ((options: SpawnOptions) => SpawnedProcess) | undefined;
}

export interface WorkerConnection {
  readonly cwd: string;
  /** The session to continue; `undefined`: a new session, whose ID Claude Code chooses. */
  readonly resume: string | undefined;
  /** Optional chain-entry UUID to resume up to and including (used by in-place rewind). */
  readonly resumeSessionAt?: string | undefined;
}

/**
 * Spawns Claude Code in its own detached process group (ADR 0012) so desktop whole-group `SIGTERM`
 * never terminates it before `ControllerRegistry` scope finalizers run, and kills the full `-pid`
 * process group on teardown while swallowing `ESRCH`.
 */
export function spawnDetachedClaudeProcess(options: SpawnOptions): SpawnedProcess {
  const isPosix = process.platform !== 'win32';
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: isPosix,
  });

  const killGroup = (signal: NodeJS.Signals): boolean => {
    const pid = child.pid;
    if (isPosix && pid !== undefined && pid > 0) {
      try {
        process.kill(-pid, signal);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        // Fallback to direct kill if process group no longer exists
      }
    }
    try {
      return child.kill(signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };

  if (options.signal) {
    if (options.signal.aborted) {
      killGroup('SIGTERM');
    } else {
      options.signal.addEventListener('abort', () => killGroup('SIGTERM'), { once: true });
    }
  }

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill: killGroup,
    on: child.on.bind(child) as SpawnedProcess['on'],
    once: child.once.bind(child) as SpawnedProcess['once'],
    off: child.off.bind(child) as SpawnedProcess['off'],
  };
}

/** The query options of one Claude SDK session. */
export const queryOptions = (options: ConnectOptions, worker: WorkerConnection): Options => ({
  cwd: worker.cwd,
  pathToClaudeCodeExecutable: options.executable,
  ...(worker.resume === undefined ? {} : { resume: worker.resume }),
  ...(worker.resumeSessionAt === undefined ? {} : { resumeSessionAt: worker.resumeSessionAt }),
  ...(options.permissionMode !== undefined ? { permissionMode: options.permissionMode } : {}),
  allowDangerouslySkipPermissions: true,
  enableFileCheckpointing: true,
  includePartialMessages: true,
  settingSources: ['user', 'project', 'local'],
  disallowedTools: [],
  forwardSubagentText: true,
  agentProgressSummaries: true,
  spawnClaudeCodeProcess: options.spawnClaudeCodeProcess ?? spawnDetachedClaudeProcess,
  ...(options.canUseTool !== undefined ? { canUseTool: options.canUseTool } : {}),
  env: {
    ...options.environment,
    // Session state events carry the authoritative `idle`; startup failure results name known
    // startup failures instead of ending with stderr alone.
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
  },
});

/**
 * Composes prompt text with zero or more Claude Code slash modifiers (`/skill1 /skill2\n<prompt>`).
 */
export const composeClaudeMessage = (
  prompt: string,
  modifiers: ReadonlyArray<Modifier>,
): string => {
  if (modifiers.length === 0) return prompt;
  const prefixes = modifiers.map((modifier) => {
    if (!modifierName.test(modifier.name)) throw new Error('Invalid Claude Code modifier name');
    return `/${modifier.name}`;
  });
  const prefix = prefixes.join(' ');
  if (prompt.length === 0) return prefix;
  const separator = prefixes.length > 1 ? '\n' : /^(\s|$)/.test(prompt) ? '' : ' ';
  return `${prefix}${separator}${prompt}`;
};

type AnthropicContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image';
      readonly source: {
        readonly type: 'base64';
        readonly media_type: ResolvedAttachment['mimeType'];
        readonly data: string;
      };
    };

/**
 * Encodes a `LiveSdkSourceCommand` into an `SDKUserMessage` with explicit `priority: 'next'`
 * (never `'now'`; `'queue'` is held by `makeLiveSdkSession`) and optional base64
 * `ImageBlockParam` attachments read from `diskPath`.
 */
export function encodeClaudeUserMessage(cmd: LiveSdkPromptCommand): SDKUserMessage {
  const text = composeClaudeMessage(cmd.prompt, cmd.modifiers);
  const priority = 'next' as const;

  if (cmd.attachments.length === 0) {
    return {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      uuid: cmd.id as NonNullable<SDKUserMessage['uuid']>,
      priority,
    };
  }

  const blocks: AnthropicContentBlock[] = [];
  for (const att of cmd.attachments) {
    const data = readFileSync(att.diskPath).toString('base64');
    blocks.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: att.mimeType,
        data,
      },
    });
  }
  if (text.length > 0) {
    blocks.push({ type: 'text', text });
  }

  return {
    type: 'user',
    message: {
      role: 'user',
      content: blocks as unknown as SDKUserMessage['message']['content'],
    },
    parent_tool_use_id: null,
    uuid: cmd.id as NonNullable<SDKUserMessage['uuid']>,
    priority,
  };
}

/** Effectful wrapper that catches attachment read errors as a structured `ToolFault`. */
export function encodeClaudeUserMessageEffect(
  cmd: LiveSdkPromptCommand,
): Effect.Effect<SDKUserMessage, ToolFault> {
  return Effect.try({
    try: () => encodeClaudeUserMessage(cmd),
    catch: () => new ToolFault({ reason: 'AttachmentUnreadable' }),
  });
}

/** Rewrites every `PermissionUpdate.destination` to `'session'` per ADR 0007 (never mutates user/project config). */
export function rewritePermissionsToSessionOnly(
  suggestions: readonly PermissionUpdate[] | undefined,
): PermissionUpdate[] {
  if (!suggestions || suggestions.length === 0) return [];
  return suggestions.map((update) => ({ ...update, destination: 'session' }));
}

export function mapClaudeModels(models: readonly ModelInfo[]): readonly ModelCapability[] {
  return models.map((model) => ({
    id: model.value,
    displayName: model.displayName,
    ...(model.description ? { description: model.description } : {}),
    supportedEfforts: model.supportedEffortLevels ? [...model.supportedEffortLevels] : [],
    defaultEffort: model.supportedEffortLevels?.includes('medium')
      ? 'medium'
      : (model.supportedEffortLevels?.[0] ?? null),
    supportsImages: true,
  }));
}

function classifyClaudeCategoryName(name: string): ContextGroupKind {
  const lower = name.trim().toLowerCase();
  if (lower === 'system prompt' || lower === 'skills' || lower === 'mcp server instructions') {
    return 'system';
  }
  if (lower === 'system tools' || lower === 'mcp tools') {
    return 'tools';
  }
  if (lower === 'memory files') {
    return 'memory';
  }
  if (lower === 'messages') {
    return 'conversation';
  }
  return 'other';
}

function extractClaudeContextGroups(
  usage: SDKControlGetContextUsageResponse,
  usedTokens: number,
): SessionContextUsage['groups'] {
  if (usedTokens <= 0) return null;
  const raw = usage as unknown as Readonly<Record<string, unknown>>;
  const byKind = new Map<ContextGroupKind, number>();
  const add = (kind: ContextGroupKind, tokens: number) => {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    byKind.set(kind, (byKind.get(kind) ?? 0) + tokens);
  };

  let memoryFromFiles = 0;
  if (Array.isArray(raw['memoryFiles'])) {
    for (const item of raw['memoryFiles']) {
      if (item && typeof item === 'object') {
        const tokens = (item as Record<string, unknown>)['tokens'];
        if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
          memoryFromFiles += tokens;
        }
      }
    }
  }
  const hasMemoryFiles = memoryFromFiles > 0;
  if (hasMemoryFiles) add('memory', memoryFromFiles);

  let skillsTokens = 0;
  const skillsField = raw['skills'];
  if (skillsField && typeof skillsField === 'object') {
    const tokens = (skillsField as Record<string, unknown>)['tokens'];
    if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
      skillsTokens = tokens;
    }
  }
  const hasSkillsField = skillsTokens > 0;
  if (hasSkillsField) add('system', skillsTokens);

  if (Array.isArray(usage.categories)) {
    for (const cat of usage.categories) {
      const catRec = cat as unknown as Readonly<Record<string, unknown>>;
      const kindField = typeof catRec['kind'] === 'string' ? catRec['kind'].toLowerCase() : null;
      if (kindField !== null && kindField !== 'used') continue;
      if (cat.isDeferred === true) continue;
      const name = typeof cat.name === 'string' ? cat.name.trim() : '';
      const lower = name.toLowerCase();
      if (
        lower === 'free space' ||
        lower === 'autocompact buffer' ||
        lower.endsWith('(deferred)')
      ) {
        continue;
      }
      if (hasMemoryFiles && lower === 'memory files') continue;
      if (hasSkillsField && lower === 'skills') continue;
      add(classifyClaudeCategoryName(name), cat.tokens);
    }
  }

  const rawGroups: ContextGroup[] = [...byKind.entries()].map(([kind, tokens]) => ({
    kind,
    tokens,
  }));
  const scaled = scaleContextGroups(rawGroups, usedTokens);
  return scaled !== null ? { items: [...scaled], estimated: true } : null;
}

export function mapClaudeContextUsage(
  usage: SDKControlGetContextUsageResponse,
  options?: { readonly estimated?: boolean | undefined },
): SessionContextUsage {
  const maxTokens =
    typeof usage.maxTokens === 'number' && Number.isFinite(usage.maxTokens) && usage.maxTokens > 0
      ? usage.maxTokens
      : 0;
  const usedTokens =
    typeof usage.totalTokens === 'number' &&
    Number.isFinite(usage.totalTokens) &&
    usage.totalTokens > 0
      ? usage.totalTokens
      : null;
  const percentage =
    usedTokens !== null && maxTokens > 0
      ? Math.min(100, Math.round((usedTokens / maxTokens) * 1000) / 10)
      : null;
  const raw = usage as unknown as Readonly<Record<string, unknown>>;
  const threshold = raw['autoCompactThreshold'];
  const autoEnabled = raw['isAutoCompactEnabled'] !== false;
  const autoCompactAtTokens =
    autoEnabled && typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0
      ? threshold
      : null;

  return {
    usedTokens,
    estimated: options?.estimated ?? false,
    maxTokens,
    percentage,
    groups: usedTokens !== null ? extractClaudeContextGroups(usage, usedTokens) : null,
    autoCompactAtTokens,
    mayCompactSooner: false,
    inputTokens: null,
    cachedTokens: null,
    outputTokens: null,
  };
}

export function mapClaudeAskUserQuestion(
  requestId: string,
  toolUseId: string | null,
  input: Record<string, unknown>,
  nowMs = Date.now(),
): Extract<PendingInteraction, { readonly kind: 'question' }> {
  const rawQuestions = Array.isArray(input['questions']) ? input['questions'] : [];
  const questions: QuestionItem[] = rawQuestions.map((raw, idx) => {
    const rec =
      typeof raw === 'object' && raw !== null ? (raw as Readonly<Record<string, unknown>>) : {};
    const rawOptions = Array.isArray(rec['options']) ? rec['options'] : [];
    const options: QuestionOption[] = rawOptions.map((opt, optIdx) => {
      const o =
        typeof opt === 'object' && opt !== null ? (opt as Readonly<Record<string, unknown>>) : {};
      const label = typeof o['label'] === 'string' ? o['label'] : `Option ${optIdx + 1}`;
      const description = typeof o['description'] === 'string' ? o['description'] : null;
      return { id: label, ...recommendedOptionLabel(label), description };
    });
    const questionText =
      typeof rec['question'] === 'string' ? rec['question'] : `Question ${idx + 1}`;
    const header =
      typeof rec['header'] === 'string' && rec['header'].length > 0 ? rec['header'] : `Q${idx + 1}`;
    return {
      id: questionText,
      tabLabel: header,
      question: questionText,
      multiSelect: rec['multiSelect'] === true,
      allowCustomAnswer: true,
      isSecret: rec['isSecret'] === true,
      options,
    };
  });
  return {
    kind: 'question',
    requestId,
    toolUseId,
    title: questions[0]?.tabLabel ?? 'Claude has a question',
    questions,
    requestedAt: nowMs,
  };
}

export function mapClaudeApprovalInteraction(
  requestId: string,
  toolName: string,
  input: Record<string, unknown>,
  opts: {
    readonly title?: string;
    readonly decisionReason?: string;
    readonly suggestions?: readonly PermissionUpdate[];
    readonly suppressAlwaysAllowRule?: boolean;
  },
  nowMs = Date.now(),
): Extract<PendingInteraction, { readonly kind: 'approval' }> {
  const canAlwaysAllow =
    Array.isArray(opts.suggestions) &&
    opts.suggestions.length > 0 &&
    opts.suppressAlwaysAllowRule !== true;
  const options: ApprovalOption[] = [
    { id: 'allow_once', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
    ...(canAlwaysAllow
      ? [
          {
            id: 'allow_always',
            label: 'Always allow',
            kind: 'allow_always' as const,
            shortcutDigit: 2 as const,
          },
        ]
      : []),
    { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: canAlwaysAllow ? 3 : 2 },
  ];
  const command = typeof input['command'] === 'string' ? input['command'] : null;
  const cwd = typeof input['cwd'] === 'string' ? input['cwd'] : null;
  const detail = opts.decisionReason ?? (command ? null : JSON.stringify(input, null, 2));
  return {
    kind: 'approval',
    requestId,
    toolName,
    title: opts.title ?? `Claude wants to use ${toolName}`,
    command,
    cwd,
    detail,
    options,
    requestedAt: nowMs,
  };
}

export function buildClaudeQuestionAllowResult(
  input: Record<string, unknown>,
  answers: Readonly<Record<string, readonly string[]>>,
): PermissionResult {
  const formatted: Record<string, string> = {};
  for (const [key, values] of Object.entries(answers)) {
    formatted[key] = values.join(', ');
  }
  return {
    behavior: 'allow',
    updatedInput: { ...input, answers: formatted },
  };
}

/**
 * The frames without the iterator's `return`. Effect awaits `return()` when the stream closes, and
 * an async generator's `return()` waits behind a pending `next()`, so an idle worker would hang
 * teardown. `close()` in the query's release is the teardown instead.
 */
export const readOnlyIterable = <A>(iterable: AsyncIterable<A>): AsyncIterable<A> => ({
  [Symbol.asyncIterator]: () => {
    const iterator = iterable[Symbol.asyncIterator]();
    return { next: () => iterator.next() };
  },
});

const graceDelay = '1 second';

export interface RunTrackerHooks {
  readonly onFrame?: (frame: SDKMessage) => Effect.Effect<readonly LiveSdkSourceEvent[]>;
  readonly onSpawn?: (spawn: SpawnRecord) => void;
  readonly toolMeta?: Map<string, TrackedToolCallMeta>;
  readonly tasks?: ClaudeTaskTracker;
  readonly wasInterrupted?: () => boolean;
  readonly isManualCompactRun?: () => boolean;
}

/**
 * Frames through the turn tracker, one input at a time.
 */
export const runTracker = (
  frames: Stream.Stream<SDKMessage, ToolFault>,
  initial: TurnState,
  hooks?: RunTrackerHooks,
): Stream.Stream<LiveSdkSourceEvent, ToolFault> =>
  Stream.callback<LiveSdkSourceEvent, ToolFault>((events) =>
    Effect.gen(function* () {
      const inputs = yield* Queue.unbounded<
        | TrackerInput
        | { readonly _tag: 'Completed' }
        | { readonly _tag: 'Ended'; readonly fault: ToolFault }
      >();
      const timer = yield* FiberHandle.make<void, never>();
      yield* frames.pipe(
        Stream.runForEach((frame) => Queue.offer(inputs, { _tag: 'Frame', frame })),
        Effect.andThen(Queue.offer(inputs, { _tag: 'Completed' })),
        Effect.catch((fault) => Queue.offer(inputs, { _tag: 'Ended', fault })),
        Effect.forkScoped,
      );

      const loop = (state: TurnState): Effect.Effect<void> =>
        Effect.gen(function* () {
          const input = yield* Queue.take(inputs);
          if (input._tag === 'Completed') return yield* Queue.end(events);
          if (input._tag === 'Ended') return yield* Queue.fail(events, input.fault);
          const [next, outputs] = step(state, input, {
            ...(hooks?.toolMeta ? { toolMeta: hooks.toolMeta } : {}),
            ...(hooks?.tasks ? { tasks: hooks.tasks } : {}),
            ...(hooks?.wasInterrupted ? { wasInterrupted: hooks.wasInterrupted() } : {}),
            ...(hooks?.isManualCompactRun
              ? { isManualCompactRun: hooks.isManualCompactRun() }
              : {}),
          });
          for (const output of outputs) {
            switch (output._tag) {
              case 'StartGrace':
                yield* FiberHandle.run(
                  timer,
                  Effect.sleep(graceDelay).pipe(
                    Effect.andThen(
                      Queue.offer(inputs, { _tag: 'GraceElapsed', grace: output.grace }),
                    ),
                    Effect.asVoid,
                  ),
                );
                break;
              case 'CancelGrace':
                yield* FiberHandle.clear(timer);
                break;
              case 'Fault':
                return yield* Queue.fail(events, output.fault);
              default:
                if (output._tag === 'SpawnUpserted' && hooks?.onSpawn) {
                  hooks.onSpawn(output.spawn);
                }
                yield* Queue.offer(events, output);
            }
          }
          if (input._tag === 'Frame' && hooks?.onFrame) {
            const extra = yield* hooks.onFrame(input.frame);
            for (const ev of extra) {
              yield* Queue.offer(events, ev);
            }
          }
          return yield* loop(next);
        });
      yield* loop(initial);
    }),
  );
