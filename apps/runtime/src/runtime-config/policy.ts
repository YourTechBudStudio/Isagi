import { createHash } from 'node:crypto';

import { defaultCompactionThreshold } from '@yourtechbudstudio/fluidcast-presets';
import { type Redacted, Schema } from 'effect';

import {
  agentHarnesses,
  appearanceSettingsDefaults,
  appearanceThemeSchema,
  chatSettingsDefaults,
  composerOptionIdSchema,
  composerOptionKeySchema,
  harnessInterfaceSchema,
  terminalSettingsDefaults,
  type AgentHarness,
  type AppearanceSettings,
  type ChatSettings,
  type HarnessInterface,
  type TerminalSettings,
} from '@isagi/shared/contracts';
import {
  parseAppearance as parseAppearanceSection,
  runtimeChatSettingsSchema,
  runtimeConfigPtyBackendSchema,
  modelProviderIdSchema,
  modelProviderSchema,
  runtimeFluidcastSchema,
  runtimeServerSettingsSchema,
  runtimeTerminalSettingsSchema,
  runtimeWorkflowSettingsSchema,
  joinIssuePath,
  schemaIssuePaths,
  type ModelProvider,
  type RuntimeConfigPtyBackend,
} from '@isagi/shared/global-config';

import { normalizeAbsoluteHomePath } from '../platform/fs/index.js';

export interface RuntimeHarnessPolicyEntry {
  readonly enabled: boolean;
  readonly installIsagiDocs: boolean;
}
export type RuntimeHarnessPolicy = Readonly<Record<AgentHarness, RuntimeHarnessPolicyEntry>>;
export type RuntimeHarnessInterfaces = Readonly<Record<AgentHarness, HarnessInterface>>;
export type RuntimeHarnessOptions = Readonly<
  Record<AgentHarness, Readonly<Record<string, string>>>
>;

export interface RuntimeHarnessPolicyState {
  readonly status: 'missing' | 'valid' | 'invalid';
  readonly onboardingComplete: boolean;
  readonly policy: RuntimeHarnessPolicy;
  readonly interfaces: RuntimeHarnessInterfaces;
  readonly options: RuntimeHarnessOptions;
  readonly revision: string;
  readonly diagnostic: string | null;
}

export interface RuntimeConfigWarning {
  readonly path: string;
  readonly reason: string;
}

/** One `modelProviders` entry, decoded on its own so an invalid one never affects another. Keys stay `Redacted`. */
export type ModelProviderEntry =
  | { readonly status: 'valid'; readonly provider: ModelProvider }
  | { readonly status: 'invalid'; readonly issuePaths: ReadonlyArray<string> };
/** By ID. A `Map`, so an ID such as `constructor` never finds an inherited member. */
export type ModelProviderEntries = ReadonlyMap<string, ModelProviderEntry>;

type FluidcastSection = typeof runtimeFluidcastSchema.Type;
/** The decoded `fluidcast` section with its defaults applied. Its models are references into `modelProviders`. */
export type FluidcastConfig = Omit<FluidcastSection, 'structuredOutput' | 'preset' | 'history'> & {
  readonly structuredOutput: boolean;
  readonly preset: { readonly profile: 'compact' | 'detailed' };
  /** Present only when the config has `history.compaction`. */
  readonly history?: {
    readonly compaction: { readonly enabled: boolean; readonly aboveInputTokens: number };
  };
};
export type FluidcastConfigState =
  | { readonly status: 'disabled' }
  | { readonly status: 'ready'; readonly config: FluidcastConfig }
  | {
      readonly status: 'invalid';
      readonly issuePaths: ReadonlyArray<string>;
      /** Present when the section is written in the format before `modelProviders`, released through v0.0.9. */
      readonly formerFormat?: true;
    };

export interface RuntimeConfigShape {
  readonly pty: { readonly backend: RuntimeConfigPtyBackend };
  readonly harnesses: RuntimeHarnessPolicyState;
  readonly workflows: { readonly additionalDirectories: readonly string[] };
  readonly terminal: TerminalSettings;
  readonly appearance: AppearanceSettings;
  readonly chat: ChatSettings;
  readonly modelProviders: ModelProviderEntries;
  readonly fluidcast: FluidcastConfigState;
  /** Listen settings; `serve` flags and environment variables outrank them. */
  readonly server: {
    readonly host?: string;
    readonly port?: number;
    /** Non-loopback hosts the Host guard admits; lowercased once here. Default none. */
    readonly allowedHosts: readonly string[];
    /** Runtime login, as written: `env.NAME` references are resolved by `access/` only when enabled. Default off. */
    readonly auth: RuntimeAuthSettings;
  };
}

export interface RuntimeAuthSettings {
  readonly enabled: boolean;
  readonly username?: Redacted.Redacted<string>;
  readonly password?: Redacted.Redacted<string>;
  readonly signingSecret?: Redacted.Redacted<string>;
}

/**
 * A section that fails startup or a mutation, reduced to where it failed. Thrown by
 * `parseRuntimeConfig` instead of the decode error, whose message can echo a configured value.
 */
export class RuntimeConfigIssues extends Error {
  readonly issuePaths: ReadonlyArray<string>;
  constructor(paths: ReadonlyArray<string>) {
    super(`config.yaml is invalid at ${paths.join(', ')}`);
    this.issuePaths = paths;
  }
}

export const disabledHarnessPolicy: RuntimeHarnessPolicy = harnessPolicyOf(() => ({
  enabled: false,
  installIsagiDocs: false,
}));

export const defaultHarnessInterfaces: RuntimeHarnessInterfaces = harnessMapOf(() => 'terminal');
export const defaultHarnessOptions: RuntimeHarnessOptions = harnessMapOf(() => ({}));

export const defaultRuntimeConfig: RuntimeConfigShape = {
  pty: { backend: 'node-pty' },
  harnesses: policyState('missing', disabledHarnessPolicy),
  workflows: { additionalDirectories: [] },
  terminal: terminalSettingsDefaults,
  appearance: appearanceSettingsDefaults,
  chat: chatSettingsDefaults,
  modelProviders: new Map(),
  fluidcast: { status: 'disabled' },
  server: { allowedHosts: [], auth: { enabled: false } },
};

const policyOnlyEntrySchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  installIsagiDocs: Schema.optional(Schema.Boolean),
});

const optionalPolicyOnlyEntry = Schema.optional(policyOnlyEntrySchema);

const policyOnlyHarnessesSchema = Schema.Struct({
  antigravity: optionalPolicyOnlyEntry,
  claude: optionalPolicyOnlyEntry,
  codex: optionalPolicyOnlyEntry,
  opencode: optionalPolicyOnlyEntry,
  pi: optionalPolicyOnlyEntry,
} satisfies Record<AgentHarness, typeof optionalPolicyOnlyEntry>);

/** Throws `RuntimeConfigIssues` for a section that must fail; `harnesses`, `modelProviders` and `fluidcast` never do. */
export function parseRuntimeConfig(value: unknown): RuntimeConfigShape {
  return parseRuntimeConfigWithWarnings(value).config;
}

export function parseRuntimeConfigWithWarnings(value: unknown): {
  readonly config: RuntimeConfigShape;
  readonly warnings: readonly RuntimeConfigWarning[];
} {
  const warnings: RuntimeConfigWarning[] = [];
  const pty = parsePty(value);
  const workflows = parseWorkflows(value);
  const terminal = parseTerminal(value);
  const appearance = parseAppearance(value);
  const chat = parseChat(value);
  const modelProviders = parseModelProviders(value, warnings);
  const fluidcast = parseFluidcast(value);
  const server = parseServer(value);
  const harnesses = parseHarnesses(value, warnings);
  return {
    config: {
      pty,
      harnesses,
      workflows,
      terminal,
      appearance,
      chat,
      modelProviders,
      fluidcast,
      server,
    },
    warnings,
  };
}

/**
 * Decodes `harnesses` policy (`enabled`, `installIsagiDocs`) independently from `interface` and
 * `options` so an invalid `interface` or `options` entry logs a warning and falls back to its
 * default without disabling harnesses.
 */
export function parseHarnesses(
  value: unknown,
  warnings: RuntimeConfigWarning[] = [],
): RuntimeHarnessPolicyState {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, 'harnesses')) {
    return policyState('missing', disabledHarnessPolicy);
  }
  const rawHarnesses = value.harnesses;
  const interfaces = decodeHarnessInterfaces(rawHarnesses, warnings);
  const options = decodeHarnessOptions(rawHarnesses, warnings);

  const policyInput = stripNonPolicyHarnessKeys(rawHarnesses);
  const decoded = Schema.decodeUnknownExit(policyOnlyHarnessesSchema)(policyInput);
  if (decoded._tag === 'Success') {
    const entries = decoded.value;
    const policy = harnessPolicyOf((id) => {
      const entry = entries[id];
      const enabled = entry?.enabled === true;
      return { enabled, installIsagiDocs: enabled && entry?.installIsagiDocs === true };
    });
    const onboardingComplete = hasCompletedOnboardingFields(value, rawHarnesses, policy);
    return policyState('valid', policy, interfaces, options, onboardingComplete);
  }
  return {
    ...policyState('invalid', disabledHarnessPolicy, interfaces, options, false),
    diagnostic: `invalid harness policy at ${schemaIssuePaths(decoded.cause).join(', ')}`,
  };
}

/**
 * Onboarding is complete iff `config.yaml` explicitly carries valid required fields:
 * 1) `appearance.theme` is explicitly present and valid, and
 * 2) `harnesses` has at least one configured entry with an explicit valid `interface`, and
 *    every enabled harness entry has an explicit valid `interface`.
 * Any stray root `onboardingComplete` key is ignored.
 */
function hasCompletedOnboardingFields(
  root: unknown,
  rawHarnesses: unknown,
  policy: RuntimeHarnessPolicy,
): boolean {
  if (!hasExplicitValidAppearanceTheme(root)) return false;
  if (!isRecord(rawHarnesses)) return false;
  let anyExplicitInterface = false;
  for (const id of agentHarnesses) {
    const hasValidInterface = hasExplicitValidHarnessInterface(rawHarnesses[id]);
    if (hasValidInterface) anyExplicitInterface = true;
    if (policy[id].enabled && !hasValidInterface) return false;
  }
  return anyExplicitInterface;
}

function hasExplicitValidAppearanceTheme(root: unknown): boolean {
  if (!isRecord(root) || !Object.prototype.hasOwnProperty.call(root, 'appearance')) return false;
  const rawAppearance = root.appearance;
  if (!isRecord(rawAppearance) || !Object.prototype.hasOwnProperty.call(rawAppearance, 'theme')) {
    return false;
  }
  return Schema.is(appearanceThemeSchema)(rawAppearance.theme);
}

function hasExplicitValidHarnessInterface(rawEntry: unknown): boolean {
  if (!isRecord(rawEntry) || !Object.prototype.hasOwnProperty.call(rawEntry, 'interface')) {
    return false;
  }
  return Schema.is(harnessInterfaceSchema)(rawEntry.interface);
}

function stripNonPolicyHarnessKeys(rawHarnesses: unknown): unknown {
  if (!isRecord(rawHarnesses)) return rawHarnesses;
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(rawHarnesses)) {
    if (isRecord(entry)) {
      const next: Record<string, unknown> = {};
      for (const [field, fieldValue] of Object.entries(entry)) {
        if (field === 'interface' || field === 'options') continue;
        next[field] = fieldValue;
      }
      cleaned[key] = next;
    } else {
      cleaned[key] = entry;
    }
  }
  return cleaned;
}

function decodeHarnessInterfaces(
  rawHarnesses: unknown,
  warnings: RuntimeConfigWarning[],
): RuntimeHarnessInterfaces {
  if (!isRecord(rawHarnesses)) return defaultHarnessInterfaces;
  return harnessMapOf((id) => {
    const entry = rawHarnesses[id];
    if (!isRecord(entry) || !Object.prototype.hasOwnProperty.call(entry, 'interface')) {
      return 'terminal';
    }
    if (entry.interface === undefined || entry.interface === null) return 'terminal';
    const decoded = Schema.decodeUnknownExit(harnessInterfaceSchema)(entry.interface);
    if (decoded._tag === 'Success') return decoded.value;
    warnings.push({ path: `harnesses.${id}.interface`, reason: 'invalid_interface_fallback' });
    return 'terminal';
  });
}

function decodeHarnessOptions(
  rawHarnesses: unknown,
  warnings: RuntimeConfigWarning[],
): RuntimeHarnessOptions {
  if (!isRecord(rawHarnesses)) return defaultHarnessOptions;
  return harnessMapOf((id) => {
    const entry = rawHarnesses[id];
    if (!isRecord(entry) || !Object.prototype.hasOwnProperty.call(entry, 'options')) {
      return {};
    }
    if (entry.options === undefined || entry.options === null) return {};
    if (!isRecord(entry.options)) {
      warnings.push({ path: `harnesses.${id}.options`, reason: 'invalid_options_fallback' });
      return {};
    }
    const decodedOptions: Record<string, string> = {};
    for (const [rawKey, rawValue] of Object.entries(entry.options)) {
      const decodedKey = Schema.decodeUnknownExit(composerOptionKeySchema)(rawKey);
      const decodedValue = Schema.decodeUnknownExit(composerOptionIdSchema)(rawValue);
      if (decodedKey._tag === 'Success' && decodedValue._tag === 'Success') {
        decodedOptions[decodedKey.value] = decodedValue.value;
      } else {
        warnings.push({
          path: `harnesses.${id}.options.${rawKey}`,
          reason: 'invalid_option_fallback',
        });
      }
    }
    return decodedOptions;
  });
}

/**
 * The `modelProviders` section, entry by entry. It never throws: an invalid entry warns and stays, so
 * whatever names it can say where it is wrong. A section that is not a map warns and has no entries.
 */
export function parseModelProviders(
  value: unknown,
  warnings: RuntimeConfigWarning[] = [],
): ModelProviderEntries {
  const entries = new Map<string, ModelProviderEntry>();
  if (!isRecord(value) || value.modelProviders === undefined || value.modelProviders === null)
    return entries;
  if (!isRecord(value.modelProviders)) {
    warnings.push({ path: 'modelProviders', reason: 'invalid_model_provider' });
    return entries;
  }
  for (const [id, raw] of Object.entries(value.modelProviders)) {
    const path = ['modelProviders', id];
    const entry = Schema.is(modelProviderIdSchema)(id)
      ? decodeModelProvider(raw, path)
      : { status: 'invalid' as const, issuePaths: [joinIssuePath(path)] };
    if (entry.status === 'invalid') {
      for (const issuePath of entry.issuePaths)
        warnings.push({ path: issuePath, reason: 'invalid_model_provider' });
    }
    entries.set(id, entry);
  }
  return entries;
}

function decodeModelProvider(raw: unknown, path: ReadonlyArray<string>): ModelProviderEntry {
  const decoded = Schema.decodeUnknownExit(modelProviderSchema)(raw, strictDecode);
  return decoded._tag === 'Success'
    ? { status: 'valid', provider: decoded.value }
    : { status: 'invalid', issuePaths: schemaIssuePaths(decoded.cause, path) };
}

/**
 * A misplaced or misspelled field would otherwise be dropped in silence. Every issue is reported at
 * once, because each fix needs a restart.
 */
const strictDecode = { onExcessProperty: 'error', errors: 'all' } as const;

/**
 * The `fluidcast` section. A missing or not-enabled section is `disabled` and is not validated; an
 * invalid enabled one is `invalid` with issue paths. Whether the models it names are usable is decided
 * when Fluidcast asks `ModelProviders` for them. It never throws, so it cannot fail startup or a
 * harness-policy write.
 */
export function parseFluidcast(value: unknown): FluidcastConfigState {
  if (!isRecord(value) || !isRecord(value.fluidcast) || value.fluidcast.enabled !== true)
    return { status: 'disabled' };
  const decoded = Schema.decodeUnknownExit(runtimeFluidcastSchema)(value.fluidcast, strictDecode);
  if (decoded._tag === 'Failure') {
    return {
      status: 'invalid',
      issuePaths: schemaIssuePaths(decoded.cause, ['fluidcast']),
      ...(isFormerFluidcastFormat(value.fluidcast) ? { formerFormat: true } : {}),
    };
  }
  const { history, ...section } = decoded.value;
  const compaction = history?.compaction;
  return {
    status: 'ready',
    config: {
      ...section,
      structuredOutput: section.structuredOutput ?? false,
      preset: { profile: section.preset?.profile ?? 'detailed' },
      ...(compaction === undefined
        ? {}
        : {
            history: {
              compaction: {
                enabled: compaction.enabled ?? false,
                aboveInputTokens: compaction.aboveInputTokens ?? defaultCompactionThreshold,
              },
            },
          }),
    },
  };
}

/** Before `modelProviders`, each model held its own connection and `preset` held the voice. */
function isFormerFluidcastFormat(section: Readonly<Record<string, unknown>>): boolean {
  const { languageModel, summaryModel, speech, preset } = section;
  return (
    [languageModel, summaryModel, speech].some(
      (model) => isRecord(model) && ('apiKey' in model || 'baseUrl' in model),
    ) ||
    (isRecord(preset) && 'voice' in preset)
  );
}

function parseTerminal(value: unknown): TerminalSettings {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, 'terminal')) {
    return terminalSettingsDefaults;
  }
  const decoded = decodeSection(runtimeTerminalSettingsSchema, value.terminal, ['terminal']);
  return {
    scrollbackLines: decoded.scrollbackLines ?? terminalSettingsDefaults.scrollbackLines,
    cache: {
      idleTtlMinutes:
        decoded.cache?.idleTtlMinutes ?? terminalSettingsDefaults.cache.idleTtlMinutes,
      maxHiddenSessions:
        decoded.cache?.maxHiddenSessions ?? terminalSettingsDefaults.cache.maxHiddenSessions,
      maxEstimatedBufferMiB:
        decoded.cache?.maxEstimatedBufferMiB ??
        terminalSettingsDefaults.cache.maxEstimatedBufferMiB,
    },
  };
}

export function parseAppearance(value: unknown): AppearanceSettings {
  const parsed = parseAppearanceSection(value);
  if (parsed.status === 'invalid') throw new RuntimeConfigIssues(parsed.issuePaths);
  return parsed.appearance;
}

export function parseChat(value: unknown): ChatSettings {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, 'chat')) {
    return chatSettingsDefaults;
  }
  if (value.chat === undefined || value.chat === null) {
    return chatSettingsDefaults;
  }
  const decoded = decodeSection(runtimeChatSettingsSchema, value.chat, ['chat']);
  return {
    verbosity: decoded.verbosity ?? chatSettingsDefaults.verbosity,
  };
}

function parseServer(value: unknown): RuntimeConfigShape['server'] {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, 'server')) {
    return defaultRuntimeConfig.server;
  }
  const decoded = decodeSection(runtimeServerSettingsSchema, value.server, ['server']);
  return {
    ...(decoded.host === undefined ? {} : { host: decoded.host }),
    ...(decoded.port === undefined ? {} : { port: decoded.port }),
    allowedHosts: (decoded.allowedHosts ?? []).map((entry) => entry.toLowerCase()),
    auth: {
      enabled: decoded.auth?.enabled ?? false,
      ...(decoded.auth?.username === undefined ? {} : { username: decoded.auth.username }),
      ...(decoded.auth?.password === undefined ? {} : { password: decoded.auth.password }),
      ...(decoded.auth?.signingSecret === undefined
        ? {}
        : { signingSecret: decoded.auth.signingSecret }),
    },
  };
}

function parseWorkflows(value: unknown): RuntimeConfigShape['workflows'] {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, 'workflows')) {
    return { additionalDirectories: [] };
  }
  const decoded = decodeSection(runtimeWorkflowSettingsSchema, value.workflows, ['workflows']);
  return {
    additionalDirectories: (decoded.additionalDirectories ?? []).map((directory, index) => {
      try {
        return normalizeAbsoluteHomePath(directory);
      } catch {
        // The error message quotes the configured path; only its location is kept.
        throw new RuntimeConfigIssues([
          joinIssuePath(['workflows', 'additionalDirectories', index]),
        ]);
      }
    }),
  };
}

export function harnessPolicyRevision(
  status: RuntimeHarnessPolicyState['status'],
  policy: RuntimeHarnessPolicy,
) {
  return createHash('sha256')
    .update(JSON.stringify({ presence: status, policy }))
    .digest('hex');
}

function policyState(
  status: RuntimeHarnessPolicyState['status'],
  policy: RuntimeHarnessPolicy,
  interfaces: RuntimeHarnessInterfaces = defaultHarnessInterfaces,
  options: RuntimeHarnessOptions = defaultHarnessOptions,
  onboardingComplete = false,
): RuntimeHarnessPolicyState {
  return {
    status,
    onboardingComplete,
    policy,
    interfaces,
    options,
    revision: harnessPolicyRevision(status, policy),
    diagnostic: null,
  };
}

function parsePty(value: unknown): RuntimeConfigShape['pty'] {
  if (!isRecord(value) || !isRecord(value.pty) || value.pty.backend == null)
    return { backend: 'node-pty' };
  return {
    backend: decodeSection(runtimeConfigPtyBackendSchema, value.pty.backend, ['pty', 'backend']),
  };
}

function decodeSection<S extends Schema.Decoder<unknown>>(
  schema: S,
  value: unknown,
  path: ReadonlyArray<string>,
): S['Type'] {
  const decoded = Schema.decodeUnknownExit(schema)(value);
  if (decoded._tag === 'Success') return decoded.value;
  throw new RuntimeConfigIssues(schemaIssuePaths(decoded.cause, path));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** One entry per roster harness, so the policy cannot miss a harness the roster gains. */
function harnessPolicyOf(
  entry: (harness: AgentHarness) => RuntimeHarnessPolicyEntry,
): RuntimeHarnessPolicy {
  return harnessMapOf(entry);
}

function harnessMapOf<V>(entry: (harness: AgentHarness) => V): Readonly<Record<AgentHarness, V>> {
  // `Object.fromEntries` cannot carry the key type; iterating the roster is what makes it total.
  return Object.fromEntries(agentHarnesses.map((harness) => [harness, entry(harness)])) as Record<
    AgentHarness,
    V
  >;
}
