import { isIP } from 'node:net';

import { Schema } from 'effect';

import {
  chatVerbositySchema,
  composerOptionIdSchema,
  composerOptionKeySchema,
  harnessInterfaceSchema,
  terminalSettingsBounds,
  type AgentHarness,
  type ChatVerbosity,
  type ComposerOptionId,
  type ComposerOptionKey,
  type HarnessInterface,
} from '../contracts/index.js';

export {
  chatVerbositySchema,
  composerOptionIdSchema,
  composerOptionKeySchema,
  harnessInterfaceSchema,
  type ChatVerbosity,
  type ComposerOptionId,
  type ComposerOptionKey,
  type HarnessInterface,
};

function optionalBoundedInteger(maximum: number, description: string) {
  return Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }))).annotate({
    description,
  });
}

export const runtimeConfigPtyBackendSchema = Schema.Literals(['node-pty']).annotate({
  description:
    'PTY backend used for new runtime-managed processes. node-pty is currently the only backend. Missing or null defaults to node-pty. Any other value prevents Isagi from starting. Changing this setting requires restarting Isagi.',
});

export const runtimeHarnessPolicyEntrySchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean).annotate({
    description:
      'Whether Isagi may create new processes for this harness. Missing defaults to false. Existing live processes remain attachable when disabled. Applied live.',
  }),
  installIsagiDocs: Schema.optional(Schema.Boolean).annotate({
    description:
      'Whether Isagi maintains the reserved global isagi-docs skill in this harness native skill directory. Missing defaults to false and the value is ignored unless enabled is true. Isagi replaces the whole isagi-docs folder when it reconciles, so local edits to it are lost; each harness gets a complete copy. Disabling does not uninstall prior content. Applied live.',
  }),
  interface: Schema.optional(harnessInterfaceSchema).annotate({
    description:
      'Preferred interface for newly created panes of this harness: terminal (native TUI) or gui (custom Chat UI, when the harness has an SDK driver). Missing defaults to terminal. Applied live to new panes.',
  }),
  options: Schema.optional(Schema.Record(composerOptionKeySchema, composerOptionIdSchema)).annotate(
    {
      description:
        'Starting composer options for new GUI panes of this harness, keyed by the option groups the harness declares: Claude Code and Antigravity declare approvalMode (ask, auto-edit, auto, bypass); Codex declares approvalMode (ask, auto, bypass); OpenCode declares agent (any selectable primary agent ID from the user OpenCode setup, such as build or plan); Pi declares none. When set, a value is used over any last-used value; a value the harness does not offer falls back to its default with a notice. Does not affect terminal panes. Applied live to new panes.',
    },
  ),
});

const optionalHarnessPolicyEntry = Schema.optional(runtimeHarnessPolicyEntrySchema);

// A struct, not a record over the roster, so this shipped schema names every key it accepts; `satisfies` fails
// typecheck if the keys drift from the roster in either direction.
export const runtimeHarnessPolicySchema = Schema.Struct({
  pi: optionalHarnessPolicyEntry,
  opencode: optionalHarnessPolicyEntry,
  claude: optionalHarnessPolicyEntry,
  codex: optionalHarnessPolicyEntry,
  antigravity: optionalHarnessPolicyEntry,
} satisfies Record<AgentHarness, typeof optionalHarnessPolicyEntry>).annotate({
  description:
    'Per-harness process-creation and Isagi Docs installation policy. Missing harness entries default both settings to false. Onboarding is complete only when appearance.theme is explicitly set and at least one harness entry—and every enabled harness—sets an explicit valid interface.',
});

export const runtimeWorkflowSettingsSchema = Schema.Struct({
  additionalDirectories: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'Additional machine-global workflow collection directories, ordered from lower to higher priority. Each entry is a collection root containing <key>/ package directories, not a single package. Entries must be absolute paths or use ~ for the current user home directory; quote a bare "~", because an unquoted ~ is YAML null. Relative paths, environment variables and ~otheruser are not supported, and a malformed entry prevents Isagi from starting. A missing directory is skipped with a warning; an unreadable one is a discovery error. Changes require restarting Isagi.',
  }),
}).annotate({
  description:
    'Workflow discovery settings. Additional directories extend the built-in data-root and project workflow sources.',
});

export const runtimeTerminalSettingsSchema = Schema.Struct({
  scrollbackLines: optionalBoundedInteger(
    terminalSettingsBounds.scrollbackLines.maximum,
    'Normal-buffer terminal history in lines. Missing defaults to 5000. Accepts integers from 0 through 100000; zero retains only the active screen. This setting is global and changing it requires restarting Isagi.',
  ),
  cache: Schema.optional(
    Schema.Struct({
      idleTtlMinutes: optionalBoundedInteger(
        terminalSettingsBounds.cache.idleTtlMinutes.maximum,
        'Minutes a hidden terminal presentation may remain cached. Missing defaults to 180. Accepts integers from 0 through 10080; zero makes hidden heavy entries immediately ineligible. This setting is global and changing it requires restarting Isagi.',
      ),
      maxHiddenSessions: optionalBoundedInteger(
        terminalSettingsBounds.cache.maxHiddenSessions.maximum,
        'Maximum hidden terminal presentations retained in memory. Missing defaults to 4. Accepts integers from 0 through 32; zero makes hidden heavy entries immediately ineligible. This setting is global and changing it requires restarting Isagi.',
      ),
      maxEstimatedBufferMiB: optionalBoundedInteger(
        terminalSettingsBounds.cache.maxEstimatedBufferMiB.maximum,
        'Estimated parsed-buffer memory budget in MiB. Missing defaults to 64. Accepts integers from 0 through 2048; zero makes hidden heavy entries immediately ineligible. Visible terminals may temporarily exceed this budget. This setting is global and changing it requires restarting Isagi.',
      ),
    }).annotate({
      description:
        'Process-local retention settings for hidden terminal presentations. Visible terminals are never evicted.',
    }),
  ),
}).annotate({
  description:
    'Global terminal presentation history and cache retention settings. Missing fields use defaults; a malformed value prevents Isagi from starting. Changes require restarting Isagi.',
});

export const runtimeAppearanceSettingsSchema = Schema.Struct({
  theme: Schema.optional(Schema.Literals(['dark', 'light'])).annotate({
    description:
      'Color theme for the Isagi app: dark (Catppuccin Macchiato) or light (Catppuccin Latte). Missing defaults to light; any other value prevents Isagi from starting. Terminals and Fluidcast follow it; embedded editors keep their own theme. Applied live.',
  }),
}).annotate({
  description: 'How the Isagi app looks. Missing fields use defaults. Applied live.',
});

export const runtimeChatSettingsSchema = Schema.Struct({
  verbosity: Schema.optional(chatVerbositySchema).annotate({
    description:
      'Tool-run detail level in Chat UI: medium (accordion and 3-line conveyor) or high (always expanded). Missing defaults to medium; any other value prevents Isagi from starting. Applied live.',
  }),
}).annotate({
  description: 'Custom Chat UI settings. Missing fields use defaults. Applied live.',
});

const hostnamePattern = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
// The rest of a `*.` entry: a domain name, never an IP literal or anything ending in a numeric label.
const isWildcardSuffix = (rest: string) =>
  hostnamePattern.test(rest) &&
  isIP(rest) === 0 &&
  !/^\d+$/.test(rest.slice(rest.lastIndexOf('.') + 1));

const allowedHostEntry = Schema.String.check(
  Schema.makeFilter(
    (entry: string) =>
      entry === '*' ||
      isIP(entry) !== 0 ||
      hostnamePattern.test(entry) ||
      (entry.startsWith('*.') && isWildcardSuffix(entry.slice(2))),
    {
      description:
        'a hostname, an IP address, *.<domain> or *, without scheme, port, path or brackets; a wildcard is allowed only as the whole first label',
    },
  ),
);

// A secret written in config.yaml: a value starting with `env.` names an environment variable; anything else is the
// secret itself. Shared by the model provider keys and `server.auth`, and resolved by `resolveSecretReference`.
const secretReference = Schema.RedactedFromValue(
  Schema.String.check(Schema.isPattern(/^(?!env\.)|^env\.[A-Za-z_][A-Za-z0-9_]*$/)),
);

const authSecretReferenceDescription =
  'Write it inline, or write env.NAME to read it from the NAME environment variable of your login shell; only the lowercase env. prefix is a reference. A variable whose name starts with ISAGI_ always reads as unset. When login is on, a missing value or an unset or empty variable prevents Isagi from starting, and the error names the field and variable. Changes require restarting Isagi.';

export const runtimeAuthSettingsSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean).annotate({
    description:
      'Require a login for the browser workbench and the runtime API. Missing or false leaves the runtime open to every host allowedHosts admits. Changes require restarting Isagi.',
  }),
  username: Schema.optional(secretReference).annotate({
    description: `The username a browser signs in with. ${authSecretReferenceDescription}`,
  }),
  password: Schema.optional(secretReference).annotate({
    description: `The password a browser signs in with. Changing it keeps browsers that are already signed in. ${authSecretReferenceDescription}`,
  }),
  signingSecret: Schema.optional(secretReference).annotate({
    description: `Signs the login cookie, which keeps a browser signed in for a week. Generate one with openssl rand -hex 32. Changing it signs every browser out. ${authSecretReferenceDescription}`,
  }),
}).annotate({
  description:
    "Optional login for the browser workbench and the runtime API. A browser signs in once with username and password and stays signed in for a week of inactivity. Isagi's own terminals, agents and workflows, and the desktop app with its own runtime, keep working without signing in; isagi in a plain shell cannot reach a runtime with login on. A light lock for a shared network, not hardened security. When enabled is false, the other fields are not checked. Changes require restarting Isagi.",
});

export const runtimeServerSettingsSchema = Schema.Struct({
  host: Schema.optional(Schema.NonEmptyString).annotate({
    description:
      'The exact address the runtime listens on. Missing defaults to 127.0.0.1, reachable from this machine only; use 0.0.0.0 to listen on every interface. A desktop-managed runtime needs 127.0.0.1 or 0.0.0.0. The isagi serve --host flag and ISAGI_HOST override it. Changes require restarting Isagi. A specific non-loopback address must also be listed in allowedHosts.',
  }),
  port: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 })),
  ).annotate({
    description:
      'The TCP port the runtime listens on, from 0 through 65535. Missing or 0 picks a free port on every start; set a fixed port such as 11299 for a server you return to. The isagi serve --port flag and ISAGI_PORT override it. Changes require restarting Isagi.',
  }),
  allowedHosts: Schema.optional(Schema.Array(allowedHostEntry)).annotate({
    description:
      "Hostnames or IP addresses, other than loopback, that may reach the runtime. Requests whose Host header names anything else are refused with api_host_not_allowed; this guards against DNS rebinding. List the machine's .ts.net name when the runtime sits behind tailscale serve, or the LAN name or address you browse to when it listens on 0.0.0.0. When host is a specific non-loopback address, list that address too: Isagi's own terminals, agents and workflows call the runtime at it. Entries are exact hostnames or IP addresses, without scheme or port. A leading *. admits every subdomain of the rest (any number of labels, not the domain itself), and * admits every host. Prefer the narrowest entry, for example *.<your-tailnet>.ts.net, and use * only when necessary. Changes require restarting Isagi.",
  }),
  auth: Schema.optional(runtimeAuthSettingsSchema),
}).annotate({
  description:
    'Where the runtime listens, and whether it requires a login (auth). Precedence for host and port: isagi serve flags, then ISAGI_HOST/ISAGI_PORT, then this section, then the defaults. A malformed value prevents Isagi from starting. Changes require restarting Isagi.',
});

// Lowercase words joined by single hyphens, so an ID reads the same in config, workflows and shell arguments.
export const modelProviderIdSchema = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(-[a-z0-9]+)*$/),
).annotate({
  description:
    'ID of a model provider: lowercase letters, digits and single hyphens, for example local-qwen.',
});

const modelProviderKeyDescription =
  'It stays in the runtime. Write env.NAME, for example env.OPENAI_API_KEY, to read it from the NAME environment variable of your login shell instead; only the lowercase env. prefix is a reference. An unset or empty variable makes whatever uses this provider unavailable, and the runtime log names the field and variable.';

const modelProviderBaseUrl = Schema.optional(Schema.NonEmptyString).annotate({
  description:
    "API base URL. Missing uses the default of the type's own API; set it for a proxy or a local server.",
});

export const modelProviderSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('openai').annotate({
      description:
        'OpenAI, or a server that offers its Responses API: language models use the Responses API and speech uses /audio/speech.',
    }),
    apiKey: secretReference.annotate({ description: `API key. ${modelProviderKeyDescription}` }),
    baseUrl: modelProviderBaseUrl,
  }),
  Schema.Struct({
    type: Schema.Literal('openai-compatible').annotate({
      description:
        'Any OpenAI-compatible server, such as a local one: language models use the Chat Completions API and speech uses /audio/speech.',
    }),
    apiKey: Schema.optional(secretReference).annotate({
      description: `API key, if the server needs one. ${modelProviderKeyDescription}`,
    }),
    baseUrl: modelProviderBaseUrl,
  }),
  Schema.Struct({
    type: Schema.Literal('anthropic').annotate({
      description: "Anthropic's Messages API. Language models only; it has no speech.",
    }),
    apiKey: secretReference.annotate({ description: `API key. ${modelProviderKeyDescription}` }),
    baseUrl: modelProviderBaseUrl,
  }),
]);

export const runtimeModelProvidersSchema = Schema.Record(
  modelProviderIdSchema,
  modelProviderSchema,
).annotate({
  description:
    'Connections to model APIs, keyed by an ID you choose. Features name a provider by its ID and pick the model themselves, so one entry serves every model, language or speech, of that API. An unknown field is an error. An invalid entry never stops Isagi from starting; it makes only what uses it unavailable. Changes require restarting Isagi.',
});

const maxOutputTokensOption = Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
  description: 'Upper bound on tokens per generation. Missing uses the API default.',
});

const openAiTemperatureOption = Schema.optional(
  Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
).annotate({
  description: 'Sampling temperature from 0 through 2. Missing uses the API default.',
});

const openAiServiceTierOption = Schema.optional(Schema.NonEmptyString).annotate({
  description:
    'Processing tier the API serves requests with, for example priority or flex on OpenAI. Missing uses the API default.',
});

/** The `options` a language model accepts, by the `type` of its provider. An unknown option is an error. */
export const languageModelOptionsSchemas = {
  openai: Schema.Struct({
    reasoningEffort: Schema.optional(
      Schema.Literals(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    ).annotate({
      description:
        'Reasoning effort. Each model accepts only some values. Missing uses the API default.',
    }),
    verbosity: Schema.optional(Schema.Literals(['low', 'medium', 'high'])).annotate({
      description: 'How long replies tend to be. Missing uses the API default.',
    }),
    temperature: openAiTemperatureOption,
    maxOutputTokens: maxOutputTokensOption,
    serviceTier: openAiServiceTierOption,
  }),
  'openai-compatible': Schema.Struct({
    reasoningEffort: Schema.optional(
      Schema.Literals(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']),
    ).annotate({
      description: 'Reasoning effort, for servers that accept it. Missing uses the server default.',
    }),
    temperature: openAiTemperatureOption,
    maxOutputTokens: maxOutputTokensOption,
    serviceTier: openAiServiceTierOption,
    extraBody: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)).annotate({
      description:
        "Extra top-level fields for the request body, sent as written and not checked, for example chat_template_kwargs: { enable_thinking: false }. A field Isagi already sends, such as model or messages, keeps Isagi's value.",
    }),
  }),
  anthropic: Schema.Struct({
    reasoningEffort: Schema.optional(
      Schema.Literals(['low', 'medium', 'high', 'xhigh', 'max']),
    ).annotate({
      description: 'Effort: low, medium, high, xhigh or max. Missing uses the model default.',
    }),
    thinking: Schema.optional(Schema.Literals(['adaptive', 'disabled'])).annotate({
      description:
        'Extended thinking: adaptive lets the model decide how much to think; disabled turns it off. Not every model accepts both. Missing uses the model default.',
    }),
    fast: Schema.optional(Schema.Boolean).annotate({
      description:
        'Whether to request fast mode, which generates faster at a higher price. Only models that offer fast mode accept it. Missing defaults to false.',
    }),
    temperature: Schema.optional(
      Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    ).annotate({
      description:
        'Sampling temperature from 0 through 1. Missing uses the API default; newer models reject any temperature, so leave it unset for them.',
    }),
    maxOutputTokens: maxOutputTokensOption,
    serviceTier: Schema.optional(Schema.Literals(['auto', 'standard_only'])).annotate({
      description:
        'auto uses priority capacity when your account has it; standard_only never does. Missing uses the API default.',
    }),
  }),
} satisfies Record<ModelProviderType, Schema.Top>;

/** The `options` a speech model accepts, on every provider that has speech. An unknown option is an error. */
export const speechOptionsSchema = Schema.Struct({
  voice: Schema.NonEmptyString.annotate({
    description: 'Voice name the speech API accepts, for example alloy. Required.',
  }),
  instructions: Schema.optional(Schema.String).annotate({
    description: 'Delivery instructions for the voice, for models that accept them.',
  }),
  speed: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))).annotate({
    description:
      "Speaking speed multiplier (> 0), for example 1.1. Missing leaves the speech API's default (1.0 on OpenAI).",
  }),
  format: Schema.optional(Schema.Literals(['opus', 'mp3', 'wav'])).annotate({
    description: 'Audio format. Missing defaults to opus.',
  }),
});

// `options` stays open here because what it accepts depends on the provider's type, which is only known once the
// provider is looked up. The runtime's model-providers module checks it then.
const modelReferenceFields = {
  provider: modelProviderIdSchema.annotate({
    description: 'ID of an entry in modelProviders.',
  }),
  model: Schema.NonEmptyString.annotate({
    description:
      "Model ID sent to the provider's API, for example claude-sonnet-5-5 or gpt-4o-mini-tts.",
  }),
};

export const languageModelReferenceSchema = Schema.Struct({
  ...modelReferenceFields,
  options: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)).annotate({
    description:
      'Settings for this use of the model. languageModelOptionsSchemas lists what each provider type accepts; anything else makes the feature unavailable, and the runtime log names the option.',
  }),
});

export const speechModelReferenceSchema = Schema.Struct({
  ...modelReferenceFields,
  options: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)).annotate({
    description:
      'Settings for this use of the model, as speechOptionsSchema lists them. voice is required. An invalid option makes the feature unavailable, and the runtime log names it.',
  }),
});

export const runtimeFluidcastSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean).annotate({
    description:
      'Whether agent panes can switch to Fluidcast voice mode. Missing defaults to false; while false, the rest of this section is not validated.',
  }),
  languageModel: languageModelReferenceSchema.annotate({
    description: "The language model that writes the voice's replies.",
  }),
  summaryModel: Schema.optional(languageModelReferenceSchema).annotate({
    description:
      "An optional second, usually cheaper, language model that writes the progress sentences read while the agent works and the history summaries. Missing: the voice's model writes them.",
  }),
  speech: speechModelReferenceSchema.annotate({
    description:
      'The text-to-speech model and voice. Its provider must be of type openai or openai-compatible.',
  }),
  structuredOutput: Schema.optional(Schema.Boolean).annotate({
    description:
      "Whether to ask the API to constrain each reply of languageModel to Fluidcast's output JSON Schema. Turn it on for local models that drift from the expected format. Needs a provider of type openai-compatible or anthropic; with type openai, voice mode is unavailable. Missing defaults to false.",
  }),
  preset: Schema.optional(
    Schema.Struct({
      profile: Schema.optional(Schema.Literals(['compact', 'detailed'])).annotate({
        description:
          'Guided Walkthrough profile: detailed adds speaking guidance and examples to the prompt; compact leaves them out. Missing defaults to detailed. Use detailed when not sure.',
      }),
    }),
  ).annotate({ description: 'The Guided Walkthrough preset.' }),
  history: Schema.optional(
    Schema.Struct({
      compaction: Schema.optional(
        Schema.Struct({
          enabled: Schema.optional(Schema.Boolean).annotate({
            description: 'Whether to compact the history. Missing defaults to false.',
          }),
          aboveInputTokens: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
            description:
              "Compact once the generation that forwards your words to the agent read more than this many input tokens: the provider's total, cache reads included. A provider that reports no count compacts after every forward. Missing defaults to 56000, which keeps the input within a 64K-token context window.",
          }),
        }),
      ).annotate({
        description:
          "Rolling summaries of the voice's conversation. Once a forward to the agent passes aboveInputTokens, everything before that forward is summarized in the background into one summary, which the voice reads in its place. Only the voice's view changes: you, the transcript and the agent keep the full conversation. The summary model writes it, else the voice's model. On paid APIs with cheap cache reads, such as Anthropic, it costs more than it saves unless a cheap model writes the summaries or the threshold is high. Off unless enabled is true.",
      }),
    }),
  ).annotate({ description: "How the voice's conversation history is kept." }),
}).annotate({
  description:
    'Fluidcast voice mode for Claude Code, Codex and Antigravity agent panes. Disabled unless enabled is true. An invalid section never stops Isagi from starting; voice mode is then unavailable, as it is when a model provider it names is. An unknown field is an error. Changes require restarting Isagi.',
});

export const runtimeConfigSchema = Schema.Struct({
  pty: Schema.optional(
    Schema.Struct({
      backend: Schema.optional(Schema.NullOr(runtimeConfigPtyBackendSchema)),
    }).annotate({ description: 'Process-scoped PTY settings read when the runtime starts.' }),
  ),
  harnesses: Schema.optional(runtimeHarnessPolicySchema).annotate({
    description:
      'Harness policy and per-harness GUI preferences. Onboarding is complete only when appearance.theme is explicitly set and this section has at least one harness entry—and every enabled harness—with an explicit valid interface (an empty object does not complete onboarding). Live-safe keys apply live.',
  }),
  workflows: Schema.optional(runtimeWorkflowSettingsSchema),
  terminal: Schema.optional(runtimeTerminalSettingsSchema),
  appearance: Schema.optional(runtimeAppearanceSettingsSchema),
  chat: Schema.optional(runtimeChatSettingsSchema),
  modelProviders: Schema.optional(runtimeModelProvidersSchema),
  fluidcast: Schema.optional(runtimeFluidcastSchema),
  server: Schema.optional(runtimeServerSettingsSchema),
}).annotate({ description: 'Runtime Isagi config from <dataRoot>/config.yaml.' });

export type RuntimeConfigPtyBackend = typeof runtimeConfigPtyBackendSchema.Type;
export type ModelProvider = typeof modelProviderSchema.Type;
export type ModelProviderType = ModelProvider['type'];
export type LanguageModelReference = typeof languageModelReferenceSchema.Type;
export type SpeechModelReference = typeof speechModelReferenceSchema.Type;
export type SpeechOptions = typeof speechOptionsSchema.Type;
