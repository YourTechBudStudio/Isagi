# Model providers

The `modelProviders` section of the global config holds connections to model APIs: one entry per API and key, under an ID you choose. It defines no models. A feature that needs one names a provider ID, a model and `options` in its own section; today that is [Fluidcast](config-fluidcast.md) only. Provider types, fields and the options each type accepts are in the [schema](config-global.schema.ts).

```yaml
modelProviders:
  anthropic:
    type: anthropic
    apiKey: env.ANTHROPIC_API_KEY
  openai:
    type: openai
    apiKey: env.OPENAI_API_KEY
  local:
    type: openai-compatible
    baseUrl: http://localhost:8000/v1
```

- **One entry serves every model of its API**, language and speech alike. Add a second entry only for another key or address, such as language and speech servers on different ports.
- **Choose the type by API, not by vendor.** A proxy or self-hosted server that offers the Responses API is `openai` with a `baseUrl`; one that offers Chat Completions is `openai-compatible`.
- **`options` follow the provider's type.** After pointing a model at a provider of another type, check its options again: one the type does not accept makes the feature unavailable.
- **Renaming an ID** breaks every section that names it, so change them together.

Prefer `env.NAME` keys; Isagi reads them from the user's login-shell environment when it starts. An unusable provider never stops Isagi from starting. The feature that names it is unavailable instead, and the runtime log gives the config path and, for an unset key, the variable.
