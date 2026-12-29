# Fluidcast voice mode

The `fluidcast` section of the global config lets an enabled agent pane switch from its terminal or GUI chat into Fluidcast, a voice-and-visual player that talks through the same native agent conversation. Each of its models names an entry in [`modelProviders`](config-model-providers.md), where keys and addresses live. Fields and options are in the [schema](config-global.schema.ts).

A hosted setup, with a cheaper model for summaries:

```yaml
modelProviders:
  anthropic:
    type: anthropic
    apiKey: env.ANTHROPIC_API_KEY
  openai:
    type: openai
    apiKey: env.OPENAI_API_KEY
fluidcast:
  enabled: true
  languageModel:
    provider: anthropic
    model: claude-sonnet-5-5
    options:
      reasoningEffort: low
  summaryModel:
    provider: anthropic
    model: claude-haiku-5-5
  speech:
    provider: openai
    model: gpt-4o-mini-tts
    options:
      voice: alloy
```

A self-hosted model server for both the voice and speech:

```yaml
modelProviders:
  local:
    type: openai-compatible
    baseUrl: http://localhost:8000/v1
fluidcast:
  enabled: true
  languageModel:
    provider: local
    model: qwen
    options:
      extraBody:
        chat_template_kwargs:
          enable_thinking: false
  structuredOutput: true
  history:
    compaction:
      enabled: true
      aboveInputTokens: 56000
  speech:
    provider: local
    model: voxtral-tts
    options:
      voice: casual_female
      format: wav
      speed: 1.1
```

Model names are examples. A config that keeps `apiKey`, `baseUrl` or model settings directly under `languageModel`, `summaryModel` or `speech`, or the voice under `preset`, is in an older format that no longer works: move connections to `modelProviders` and settings, including the voice, to `options`; `structuredOutput` goes directly under `fluidcast`.

The pane's harness must be enabled under `harnesses` and launchable. A voice session lives in runtime memory only: leaving a pane pauses it, and restarting Isagi ends every voice session and returns the pane to its durable interface (`gui` or `terminal`) with the native conversation kept. Switching between GUI chat and Fluidcast shares the live SDK process without restarting it. For Claude Code, attaching reads Claude's session files with the runtime's own environment, so a `CLAUDE_CONFIG_DIR` set only in the login shell is not seen and continuing a conversation stored under it can fail.
