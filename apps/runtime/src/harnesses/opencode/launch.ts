/**
 * Pure launch rules shared by OpenCode's TUI and headless launches (program design §3.3.3, §4.2): launch-option
 * validation, model parsing, the per-session model alias and the `OPENCODE_CONFIG_CONTENT` documents.
 */
import type { HarnessLaunchOptions } from '../types.js';

export interface OpenCodeModel {
  readonly provider: string;
  readonly model: string;
}

/** `provider/model` with both parts non-empty and no `#` (effort is its own field); null otherwise. */
export function parseOpenCodeModel(value: string): OpenCodeModel | null {
  if (value.includes('#')) return null;
  const separator = value.indexOf('/');
  if (separator <= 0) return null;
  const model = value.slice(separator + 1);
  return model ? { provider: value.slice(0, separator), model } : null;
}

/** The per-session alias of a model, declared only when an effort is requested (U-2 option A). */
export const openCodeModelAlias = (model: string, agentSessionId: number) =>
  `${model}@isagi-${agentSessionId}`;

const aliasPattern = /^(.+)@isagi-\d+$/;

/** OpenCode's raw `session_v2.model` JSON. */
export interface StoredSessionModel {
  readonly id: string;
  readonly providerID: string;
  readonly variant: string | null;
}

export type DeclaredReasoning =
  | { readonly supported: true; readonly toggle: true }
  | { readonly supported: true; readonly effort: readonly [string] };

/** The reasoning an alias declares so OpenCode spells variant `effort` for the model's package. */
export function declaredReasoning(effort: string): DeclaredReasoning {
  return effort === 'thinking'
    ? { supported: true, toggle: true }
    : { supported: true, effort: [effort] };
}

export interface ModelAlias {
  readonly provider: string;
  readonly alias: string;
  readonly modelID: string;
  readonly reasoning: DeclaredReasoning | null;
}

/** The alias to re-declare on resume, with the stored variant's reasoning when it is a string other than "default". */
export function aliasOfStoredModel(stored: StoredSessionModel): ModelAlias | null {
  const match = aliasPattern.exec(stored.id);
  const modelID = match?.[1];
  if (modelID === undefined) return null;
  return {
    provider: stored.providerID,
    alias: stored.id,
    modelID,
    reasoning:
      stored.variant !== null && stored.variant !== 'default'
        ? declaredReasoning(stored.variant)
        : null,
  };
}

export interface OpenCodeLaunchRequest {
  readonly agent: string | null;
  readonly model: OpenCodeModel | null;
  /** Null when absent; never set without a model. */
  readonly effort: string | null;
}

export type OpenCodeLaunchCheck =
  | { readonly _tag: 'Accepted'; readonly request: OpenCodeLaunchRequest }
  | { readonly _tag: 'Refused'; readonly message: string };

/**
 * Refuses a model that is not `provider/model` and an effort without a model (W-3); `surface: 'terminal'` also
 * refuses a model without an agent, since only the agent's entry carries it. The workflow layer refuses the last two
 * first, so here they only keep the builder total.
 */
export function openCodeLaunchRequest(
  options: HarnessLaunchOptions,
  surface: 'terminal' | 'headless',
): OpenCodeLaunchCheck {
  const agent = options.opencode?.agent ?? null;
  let model: OpenCodeModel | null = null;
  if (options.model) {
    model = parseOpenCodeModel(options.model);
    if (model === null) {
      return {
        _tag: 'Refused',
        message: `OpenCode model "${options.model}" must be "provider/model", with the effort in its own field.`,
      };
    }
    if (surface === 'terminal' && agent === null) {
      return { _tag: 'Refused', message: 'An OpenCode model needs an agent to carry it.' };
    }
  }
  const effort = options.effort || null;
  if (effort !== null && model === null) {
    return {
      _tag: 'Refused',
      message: `An OpenCode effort needs a model: pass model as "provider/model" with effort "${effort}".`,
    };
  }
  return { _tag: 'Accepted', request: { agent, model, effort } };
}

export type OpenCodeConfigContent = Readonly<Record<string, unknown>>;

/** `OPENCODE_CONFIG_CONTENT` for a fresh launch (§3.3.3). No top-level `model` is ever set. */
export function freshConfigContent(input: {
  readonly pluginDirectory: string;
  readonly agentSessionId: number;
  readonly request: OpenCodeLaunchRequest;
}): OpenCodeConfigContent {
  const { agent, model, effort } = input.request;
  if (agent === null) return { plugins: [input.pluginDirectory] };
  if (model === null) return { plugins: [input.pluginDirectory], default_agent: agent };
  if (effort === null) {
    return {
      plugins: [input.pluginDirectory],
      default_agent: agent,
      agents: { [agent]: { model: `${model.provider}/${model.model}` } },
    };
  }
  const alias = openCodeModelAlias(model.model, input.agentSessionId);
  return {
    plugins: [input.pluginDirectory],
    default_agent: agent,
    providers: aliasProvider({
      provider: model.provider,
      alias,
      modelID: model.model,
      reasoning: declaredReasoning(effort),
    }),
    agents: { [agent]: { model: `${model.provider}/${alias}#${effort}` } },
  };
}

/** `OPENCODE_CONFIG_CONTENT` for a resume: the plugin, and the stored alias re-declared when there is one. */
export function resumeConfigContent(input: {
  readonly pluginDirectory: string;
  readonly stored: StoredSessionModel | null;
}): OpenCodeConfigContent {
  const alias = input.stored === null ? null : aliasOfStoredModel(input.stored);
  return alias === null
    ? { plugins: [input.pluginDirectory] }
    : { plugins: [input.pluginDirectory], providers: aliasProvider(alias) };
}

function aliasProvider(alias: ModelAlias) {
  return {
    [alias.provider]: {
      models: {
        [alias.alias]: {
          modelID: alias.modelID,
          ...(alias.reasoning === null ? {} : { capabilities: { reasoning: alias.reasoning } }),
        },
      },
    },
  };
}

/** `OPENCODE_CLI_CONFIG_CONTENT`: no "What's new" dialog, which would swallow the first prompt (A D-3). */
export const openCodeCliConfigContent = '{"highlights":false}';
