import { useAtomValue } from '@effect/atom-react';
import { Duration, Effect, Option } from 'effect';
import { AsyncResult, Reactivity } from 'effect/reactivity';

import {
  chatSettingsDefaults,
  type ChatVerbosity,
  type UpdateClientSettingsInput,
} from '@isagi/shared/contracts';

import { RuntimeApi } from '../runtime/client.js';
import { keys } from '../state/keys.js';
import { query } from '../state/policy.js';
import { fetchClientSettings } from '../workspace/runtime-data.js';

/**
 * The runtime's client settings. They change only through `config.yaml`, and the runtime pushes
 * `client_settings_changed` when they do, which invalidates this key; so a read is never stale on
 * its own and is kept for the whole app session. A failed read is still retried on the next mount.
 */
export const clientSettingsAtom = query(() => fetchClientSettings(), {
  keys: [keys.clientSettings],
  staleTime: Duration.infinity,
  idleTTL: Duration.infinity,
});

/**
 * The Chat UI's tool-run verbosity, live: `medium` folds tool runs into the odometer and conveyor,
 * `high` lists every call. The default until the first read lands.
 */
export const useChatVerbosity = (): ChatVerbosity =>
  useAtomValue(clientSettingsAtom, (result) =>
    Option.match(AsyncResult.value(result), {
      onNone: () => chatSettingsDefaults.verbosity,
      onSome: (settings) => settings.chat.verbosity,
    }),
  );

/**
 * Writes the live client settings to `config.yaml`. The write is uninterruptible; the settings read
 * refreshes either way (the runtime also pushes `client_settings_changed` to every page).
 */
export const updateClientSettings = (input: UpdateClientSettingsInput) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.updateClientSettings(input))).pipe(
    Effect.ensuring(Reactivity.invalidate([keys.clientSettings])),
  );
