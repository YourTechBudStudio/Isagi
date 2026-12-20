// Platform-layer barrel for `RuntimeConfig`. Do not re-export `./api.js` or `./reconcile.js`
// here: those compose `HarnessControlPlane` from `../harnesses/index.js`, which imports this
// barrel, so re-exporting them would create a load-time ESM cycle.
export type { RuntimeConfigPtyBackend } from '@isagi/shared/global-config';
export { resolveFluidcastKeys } from './fluidcast-keys.js';
export { resolveSecretReference, type SecretResolution } from './secret-reference.js';
export type {
  FluidcastConfig,
  FluidcastConfigState,
  FluidcastConnection,
  RuntimeAuthSettings,
  RuntimeConfigShape,
  RuntimeHarnessInterfaces,
  RuntimeHarnessPolicy,
  RuntimeHarnessPolicyState,
} from './policy.js';
export {
  RuntimeConfig,
  RuntimeConfigConflict,
  RuntimeConfigError,
  runtimeConfigError,
  RuntimeHarnessConfigInvalid,
  type RuntimeConfigFailure,
  type RuntimeConfigPatchResult,
  type RuntimeConfigSection,
} from './service.js';
