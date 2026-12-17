/**
 * Pure decoders for what `agy acp` sends: `initialize`, `session/list`, session open results (`session/new`,
 * `session/load`, `session/resume`), `session/prompt` results and `session/update` notifications. Every decoder
 * tolerates version drift: agy 1.5 answers protocol version 1 with v1 fields but may advertise 2, spells some
 * capabilities both camel- and snake-case, and may expose modes under `modes` and/or a `configOptions` entry with
 * `category: "mode"`. Unknown update kinds decode as `unknown`, never as a failure.
 */

export interface AcpInitializeResult {
  readonly protocolVersion: number | null;
  readonly agentName: string | null;
  readonly agentVersion: string | null;
  readonly loadSession: boolean;
  /** Which optional `session/*` methods the agent offers. */
  readonly sessionCapabilities: {
    readonly list: boolean;
    readonly resume: boolean;
    readonly close: boolean;
    readonly fork: boolean;
  };
  readonly authMethods: readonly { readonly id: string; readonly name: string | null }[];
}

export interface AcpMode {
  readonly id: string;
  readonly name: string | null;
  readonly description?: string | null | undefined;
}

/** How a session's mode is switched: the ACP `session/set_mode` method, or a `mode` config option. */
export type AcpModeRoute =
  | { readonly _tag: 'SetMode' }
  | { readonly _tag: 'ConfigOption'; readonly configId: string };

export interface AcpModes {
  readonly currentModeId: string | null;
  readonly available: readonly AcpMode[];
  /** Null when the session exposes no modes at all. */
  readonly route: AcpModeRoute | null;
}

/** An opened session (`session/new`, `session/load`, `session/resume`). */
export interface AcpOpenedSession {
  readonly sessionId: string;
  readonly modes: AcpModes;
  readonly configOptions?: readonly unknown[] | undefined;
}

export interface AcpSessionInfo {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly title: string | null;
  readonly updatedAt: string | null;
}

export interface AcpSessionPage {
  readonly sessions: readonly AcpSessionInfo[];
  readonly nextCursor: string | null;
}

/** `end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled`, or newer; null when absent. */
export interface AcpPromptResult {
  readonly stopReason: string | null;
}

export interface AcpCommand {
  readonly name: string;
  readonly description: string | null;
}

/**
 * A tool call's fields as sent. On `tool_call` absent fields are simply unknown; on `tool_call_update` an absent
 * field means "unchanged". `name` and `args` are agy extensions (the tool's own name and arguments).
 */
export interface AcpToolCallFields {
  readonly toolCallId: string;
  readonly name?: string;
  readonly title?: string;
  readonly kind?: string;
  /** `pending`, `in_progress`, `completed`, `failed`. */
  readonly status?: string;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly content?: readonly unknown[];
  readonly locations?: readonly unknown[];
}

export type AcpSessionUpdate =
  | {
      readonly kind: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk';
      /** The block's text when it is a text block, else null (images, resources). */
      readonly text: string | null;
      readonly content: unknown;
      /** Step-keyed message ID attached by `agy acp` for per-turn `session/fork` anchors. */
      readonly messageId?: string | undefined;
    }
  | { readonly kind: 'tool_call' | 'tool_call_update'; readonly toolCall: AcpToolCallFields }
  | { readonly kind: 'available_commands_update'; readonly commands: readonly AcpCommand[] }
  | { readonly kind: 'current_mode_update'; readonly currentModeId: string | null }
  | { readonly kind: 'config_option_update'; readonly configOptions: readonly unknown[] }
  | { readonly kind: 'usage_update'; readonly used: number | null; readonly size: number | null }
  | { readonly kind: 'plan'; readonly entries: readonly unknown[] }
  | { readonly kind: 'session_info_update'; readonly title: string | null }
  | { readonly kind: 'unknown'; readonly sessionUpdate: string | null; readonly raw: unknown };

export interface AcpSessionNotification {
  readonly sessionId: string;
  readonly update: AcpSessionUpdate;
}

export function decodeInitializeResult(value: unknown): AcpInitializeResult {
  const result = recordOf(value);
  const capabilities = recordOf(result.agentCapabilities ?? result.agent_capabilities);
  const session = recordOf(capabilities.sessionCapabilities ?? capabilities.session_capabilities);
  const agent = recordOf(result.agentInfo ?? result.agent_info);
  const authMethods = arrayOf(result.authMethods ?? result.auth_methods).flatMap((item) => {
    const method = recordOf(item);
    return typeof method.id === 'string'
      ? [{ id: method.id, name: stringOrNull(method.name) }]
      : [];
  });
  return {
    protocolVersion: typeof result.protocolVersion === 'number' ? result.protocolVersion : null,
    agentName: stringOrNull(agent.name),
    agentVersion: stringOrNull(agent.version),
    loadSession: (capabilities.loadSession ?? capabilities.load_session) === true,
    sessionCapabilities: {
      list: isPresent(session.list),
      resume: isPresent(session.resume),
      close: isPresent(session.close),
      fork: isPresent(session.fork),
    },
    authMethods,
  };
}

export function decodeSessionPage(value: unknown): AcpSessionPage {
  const result = recordOf(value);
  const sessions = arrayOf(result.sessions).flatMap((item) => {
    const session = recordOf(item);
    return typeof session.sessionId === 'string'
      ? [
          {
            sessionId: session.sessionId,
            cwd: stringOrNull(session.cwd),
            title: stringOrNull(session.title),
            updatedAt: stringOrNull(session.updatedAt),
          },
        ]
      : [];
  });
  const cursor = result.nextCursor;
  return { sessions, nextCursor: typeof cursor === 'string' && cursor !== '' ? cursor : null };
}

/**
 * A session open result's modes: prefers a `configOptions` entry of category `mode` (preserving
 * descriptions), falling back to `modes.availableModes`.
 */
export function decodeModes(value: unknown): AcpModes {
  const result = recordOf(value);
  const option = modeConfigOption(result.configOptions);
  if (option !== null && option.available.length > 0) return option;
  const modes = recordOf(result.modes);
  const available = arrayOf(modes.availableModes).flatMap((item) => {
    const mode = recordOf(item);
    return typeof mode.id === 'string'
      ? [
          {
            id: mode.id,
            name: stringOrNull(mode.name),
            ...(stringOrNull(mode.description) !== null
              ? { description: stringOrNull(mode.description) }
              : {}),
          },
        ]
      : [];
  });
  if (available.length > 0) {
    return {
      currentModeId: stringOrNull(modes.currentModeId),
      available,
      route: { _tag: 'SetMode' },
    };
  }
  if (option !== null) return option;
  return { currentModeId: null, available: [], route: null };
}

function modeConfigOption(value: unknown): AcpModes | null {
  for (const item of arrayOf(value)) {
    const option = recordOf(item);
    if (option.category !== 'mode' || typeof option.id !== 'string') continue;
    const available = arrayOf(option.options).flatMap((entry) => {
      const choice = recordOf(entry);
      return typeof choice.value === 'string'
        ? [
            {
              id: choice.value,
              name: stringOrNull(choice.name),
              ...(stringOrNull(choice.description) !== null
                ? { description: stringOrNull(choice.description) }
                : {}),
            },
          ]
        : [];
    });
    return {
      currentModeId: stringOrNull(option.currentValue),
      available,
      route: { _tag: 'ConfigOption', configId: option.id },
    };
  }
  return null;
}

/** A session open result, with `fallbackSessionId` when the result omits it (`session/resume` may). */
export function decodeOpenedSession(
  value: unknown,
  fallbackSessionId: string | null,
): AcpOpenedSession | null {
  const result = recordOf(value);
  const sessionId = typeof result.sessionId === 'string' ? result.sessionId : fallbackSessionId;
  if (sessionId === null) return null;
  const configOptions = arrayOf(result.configOptions);
  return {
    sessionId,
    modes: decodeModes(value),
    ...(configOptions.length > 0 ? { configOptions } : {}),
  };
}

export function decodePromptResult(value: unknown): AcpPromptResult {
  return { stopReason: stringOrNull(recordOf(value).stopReason) };
}

/** A `session/update` notification's params, or null when it names no session. */
export function decodeSessionNotification(params: unknown): AcpSessionNotification | null {
  const record = recordOf(params);
  if (typeof record.sessionId !== 'string') return null;
  return { sessionId: record.sessionId, update: decodeSessionUpdate(record.update) };
}

export function decodeSessionUpdate(value: unknown): AcpSessionUpdate {
  const update = recordOf(value);
  const kind = update.sessionUpdate;
  switch (kind) {
    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const content = recordOf(update.content);
      const rawMessageId = update.messageId ?? update.message_id;
      const messageId =
        typeof rawMessageId === 'string' && rawMessageId.length > 0 ? rawMessageId : undefined;
      return {
        kind,
        text: content.type === 'text' && typeof content.text === 'string' ? content.text : null,
        content: update.content,
        ...(messageId !== undefined ? { messageId } : {}),
      };
    }
    case 'tool_call':
    case 'tool_call_update': {
      const toolCall = decodeToolCall(update);
      return toolCall === null ? unknownUpdate(kind, value) : { kind, toolCall };
    }
    case 'available_commands_update':
      return {
        kind,
        commands: arrayOf(update.availableCommands).flatMap((item) => {
          const command = recordOf(item);
          return typeof command.name === 'string'
            ? [{ name: command.name, description: stringOrNull(command.description) }]
            : [];
        }),
      };
    case 'current_mode_update':
      return { kind, currentModeId: stringOrNull(update.currentModeId) };
    case 'config_option_update':
      return { kind, configOptions: arrayOf(update.configOptions) };
    case 'usage_update':
      return { kind, used: numberOrNull(update.used), size: numberOrNull(update.size) };
    case 'plan':
      return { kind, entries: arrayOf(update.entries) };
    case 'session_info_update':
      return { kind, title: stringOrNull(update.title) };
    default:
      return unknownUpdate(typeof kind === 'string' ? kind : null, value);
  }
}

function decodeToolCall(update: Readonly<Record<string, unknown>>): AcpToolCallFields | null {
  if (typeof update.toolCallId !== 'string') return null;
  return {
    toolCallId: update.toolCallId,
    ...(typeof update.name === 'string' ? { name: update.name } : {}),
    ...(typeof update.title === 'string' ? { title: update.title } : {}),
    ...(typeof update.kind === 'string' ? { kind: update.kind } : {}),
    ...(typeof update.status === 'string' ? { status: update.status } : {}),
    ...('rawInput' in update
      ? { rawInput: update.rawInput }
      : 'args' in update
        ? { rawInput: update.args }
        : {}),
    ...('rawOutput' in update ? { rawOutput: update.rawOutput } : {}),
    ...(Array.isArray(update.content) ? { content: update.content } : {}),
    ...(Array.isArray(update.locations) ? { locations: update.locations } : {}),
  };
}

const unknownUpdate = (sessionUpdate: string | null, raw: unknown): AcpSessionUpdate => ({
  kind: 'unknown',
  sessionUpdate,
  raw,
});

const emptyRecord: Readonly<Record<string, unknown>> = Object.freeze({});

function recordOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : emptyRecord;
}

const arrayOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null);
const numberOrNull = (value: unknown) => (typeof value === 'number' ? value : null);
/** ACP marks an optional capability by the presence of an object (often empty), not by `true`. */
const isPresent = (value: unknown) =>
  value === true || (typeof value === 'object' && value !== null);
