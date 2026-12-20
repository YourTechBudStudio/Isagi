import { Data, Effect } from 'effect';

import {
  agentHarnesses,
  type AgentHarness,
  type PatchConfigInput,
  type PatchConfigOutput,
} from '@isagi/shared/contracts';

import {
  HarnessControlPlane,
  hasSdkDriver,
  type ControlPlaneNotReady,
} from '../harnesses/index.js';
import { InternalEvents } from '../platform/events/index.js';
import type { RuntimeConfigShape } from './policy.js';
import {
  hasPatchedHarnessFields,
  RuntimeConfig,
  type RuntimeConfigConflict,
  type RuntimeConfigError,
  type RuntimeConfigPatchResult,
  type RuntimeConfigSection,
  type RuntimeHarnessConfigInvalid,
} from './service.js';

export class ConfigPatchInvalid extends Data.TaggedError('ConfigPatchInvalid')<{
  readonly message: string;
  readonly data?: unknown;
}> {}

export interface ConfigChangeReconcilerContext {
  readonly prior: RuntimeConfigShape;
  readonly next: RuntimeConfigShape;
  readonly changedSections: ReadonlySet<RuntimeConfigSection>;
}

export type ConfigChangeReconciler<R = never> = (
  context: ConfigChangeReconcilerContext,
) => Effect.Effect<Partial<PatchConfigOutput>, never, R>;

const publishHotReloadEvents: ConfigChangeReconciler<InternalEvents> = ({ prior, next }) =>
  Effect.gen(function* () {
    const events = yield* InternalEvents;
    if (next.harnesses.revision !== prior.harnesses.revision) {
      yield* events.publish({ type: 'harness_policy_changed' });
    }
    if (
      next.appearance.theme !== prior.appearance.theme ||
      next.chat.verbosity !== prior.chat.verbosity
    ) {
      yield* events.publish({
        type: 'client_settings_changed',
        theme: next.appearance.theme,
        chatVerbosity: next.chat.verbosity,
      });
    }
    return {};
  });

const reconcileHarnessDocs: ConfigChangeReconciler<HarnessControlPlane> = ({
  next,
  changedSections,
}) =>
  Effect.gen(function* () {
    if (!changedSections.has('harnesses')) {
      return {};
    }
    return yield* HarnessControlPlane.use((controlPlane) =>
      controlPlane.reconcileDocsForConfigChange(next.harnesses.revision),
    );
  });

const defaultReconcilers: readonly ConfigChangeReconciler<InternalEvents | HarnessControlPlane>[] =
  [publishHotReloadEvents, reconcileHarnessDocs];

export function reconcileConfigChange<R = never>(
  context: RuntimeConfigPatchResult,
  extraReconcilers: readonly ConfigChangeReconciler<R>[] = [],
): Effect.Effect<PatchConfigOutput, never, InternalEvents | HarnessControlPlane | R> {
  return Effect.gen(function* () {
    let output: PatchConfigOutput = {
      acceptedPolicyRevision: context.next.harnesses.revision,
    };
    for (const reconciler of defaultReconcilers) {
      const fragment = yield* reconciler(context);
      output = { ...output, ...fragment };
    }
    for (const reconciler of extraReconcilers) {
      const fragment = yield* reconciler(context);
      output = { ...output, ...fragment };
    }
    return output;
  });
}

export interface ApplyConfigPatchOptions<R = never> {
  readonly supportsSdk?: (harness: AgentHarness) => boolean;
  readonly extraReconcilers?: readonly ConfigChangeReconciler<R>[];
}

export function applyConfigPatch<R = never>(
  input: PatchConfigInput,
  options?: ApplyConfigPatchOptions<R>,
): Effect.Effect<
  PatchConfigOutput,
  | ConfigPatchInvalid
  | ControlPlaneNotReady
  | RuntimeConfigConflict
  | RuntimeHarnessConfigInvalid
  | RuntimeConfigError,
  RuntimeConfig | HarnessControlPlane | InternalEvents | R
> {
  return Effect.gen(function* () {
    const supportsSdk = options?.supportsSdk ?? hasSdkDriver;
    yield* validatePatchInput(input, supportsSdk);

    const hasHarnesses = hasPatchedHarnessFields(input.harnesses);
    if (hasHarnesses) {
      yield* HarnessControlPlane.use((controlPlane) => controlPlane.ensureInventoryReady);
    }

    // Once the config write begins, finish commit + post-commit event publication and docs
    // reconciliation uninterruptibly so a client disconnect cannot leave disk updated without
    // hot-reload events or docs reconciliation.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const patchResult = yield* RuntimeConfig.use((runtimeConfig) =>
          runtimeConfig.patchConfig(input),
        );
        return yield* reconcileConfigChange(patchResult, options?.extraReconcilers);
      }),
    );
  });
}

function validatePatchInput(
  input: PatchConfigInput,
  supportsSdk: (harness: AgentHarness) => boolean,
): Effect.Effect<void, ConfigPatchInvalid> {
  const hasAppearance = input.appearance?.theme !== undefined;
  const hasChat = input.chat?.verbosity !== undefined;
  const hasHarnesses = hasPatchedHarnessFields(input.harnesses);

  if (!hasAppearance && !hasChat && !hasHarnesses) {
    return Effect.fail(
      new ConfigPatchInvalid({
        message: 'Provide at least one config field to update (appearance, chat, or harnesses).',
      }),
    );
  }

  if (input.harnesses !== undefined) {
    for (const harness of agentHarnesses) {
      const entry = input.harnesses[harness];
      if (entry?.interface === 'gui' && !supportsSdk(harness)) {
        return Effect.fail(
          new ConfigPatchInvalid({
            message: `Harness "${harness}" does not support the gui interface.`,
            data: { harness, interface: 'gui' },
          }),
        );
      }
    }
  }

  return Effect.void;
}
