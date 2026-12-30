import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult, Atom } from 'effect/reactivity';
import { useCallback, useMemo, useState } from 'react';

import { toolIds, type ToolId, type ToolState } from '@isagi/shared/contracts';

import { signedOutAtom } from '../../lib/auth/state.js';
import { deriveStartupGate } from '../../lib/control-plane/launchability.js';
import { controlPlaneAtom } from '../../lib/control-plane/queries.js';
import { hasDesktopHost } from '../../lib/desktop-bridge.js';
import { RuntimeLocalityContext, deriveRuntimeLocality } from '../../lib/runtime/locality.js';
import { disabledQuery } from '../../lib/state/policy.js';
import { useRegistry } from '../../lib/state/registry.js';
import { makeRetryToolProvisioningAtom } from '../../lib/tools/queries.js';
import { WorkspacePage } from '../workspace/WorkspacePage.js';
import { SignedOutSurface } from './SignedOutSurface.js';
import { startupBootView } from './startup-view.js';
import { StartupBootStage } from './StartupBootStage.js';

type ToolRetryResults = Record<ToolId, AsyncResult.AsyncResult<ToolState, unknown>>;

/**
 * The single route into the workspace. It renders `WorkspacePage` — and therefore
 * mounts every workspace hook, subscription, and the command palette — only once
 * the runtime's control plane reports completed onboarding and ready tools.
 *
 * Everything before that is one persistent `StartupBootStage`: two fixed slots,
 * the workspace in the first and the stage in the second, so the stage (and its
 * `BootSurface`) keeps one tree position from connecting through onboarding and
 * the provisioning gate to the exit fade, and morphs between those states instead
 * of remounting. When the gate opens, the workspace mounts beneath the stage
 * immediately and the stage plays its one-time exit — track complete, a short
 * hold, then a room-scale fade. The fading stage never intercepts input.
 *
 * The onboarding branch is sticky: `onboardingHeld` keeps the steps mounted while
 * a Launch is in flight and after it, so a partial or failed reconciliation
 * survives the snapshot flipping to complete; the stage releases it once the
 * user can move on.
 *
 * It is also where runtime locality is derived and provided: the desktop bridge's
 * presence is fixed for the page's life, so the value is known before anything
 * mounts. Only `WorkspacePage` is wrapped: locality decides whether a command's
 * URL is worth offering, which is a question the boot, onboarding, and failure
 * surfaces never ask.
 *
 * The page never waits on the desktop: the desktop loads this page only once its
 * runtime is ready, and shows its own failure page when that runtime fails.
 *
 * First comes the signed-out branch: once the runtime has answered 401
 * (`signedOutAtom`), the gate stops reading and shows the sign-in view, or the
 * expiry screen first if the workbench was showing on this page. Unmounting the
 * workspace there also closes its socket and queries, so nothing keeps retrying
 * against a runtime that has refused the page.
 */
export function StartupGate() {
  const registry = useRegistry();
  const signedOut = useAtomValue(signedOutAtom);
  // Once the runtime has refused this page, the gate reads nothing (the old `enabled: false`); a
  // mounted read would keep earning 401s on every focus revalidation.
  const controlPlane = useAtomValue(signedOut ? disabledQuery : controlPlaneAtom);
  const { retryAtoms, retryResultsAtom } = useMemo(() => {
    const atoms = Object.fromEntries(
      toolIds.map((id) => [id, makeRetryToolProvisioningAtom(id)]),
    ) as Record<ToolId, ReturnType<typeof makeRetryToolProvisioningAtom>>;
    const results = Atom.make(
      (get) => Object.fromEntries(toolIds.map((id) => [id, get(atoms[id])])) as ToolRetryResults,
    );
    return { retryAtoms: atoms, retryResultsAtom: results };
  }, []);
  const retryProvisioning = useAtomValue(retryResultsAtom);
  const [onboardingHeld, setOnboardingHeld] = useState(false);
  const [splashDone, setSplashDone] = useState(false);

  const onRetryProvisioning = useCallback(
    (toolId: ToolId) => {
      registry.set(retryAtoms[toolId], undefined);
    },
    [registry, retryAtoms],
  );

  const snapshot = Option.getOrUndefined(AsyncResult.value(controlPlane));
  const gate = snapshot ? deriveStartupGate(snapshot) : null;
  // Ahead of the boot stage and the workspace: unmounting the workspace here closes its socket and
  // queries.
  if (signedOut) {
    return <SignedOutSurface />;
  }

  const inOnboarding = Boolean(snapshot && (gate?.kind === 'onboarding' || onboardingHeld));
  const blockingView = inOnboarding
    ? null
    : startupBootView({
        controlPlane,
        retryProvisioning,
        // Not `useAtomRefresh`: that would mount the read while the page is signed out.
        onRetry: () => registry.refresh(controlPlaneAtom),
        onRetryProvisioning,
      });
  const isReady = !inOnboarding && blockingView === null;

  return (
    <>
      {isReady ? (
        <RuntimeLocalityContext.Provider
          value={deriveRuntimeLocality({
            hosted: hasDesktopHost(),
            browserLocalAssertion: import.meta.env.VITE_ISAGI_RUNTIME_LOCAL,
          })}
        >
          <WorkspacePage />
        </RuntimeLocalityContext.Provider>
      ) : null}
      {!isReady || !splashDone ? (
        <StartupBootStage
          exiting={isReady}
          inOnboarding={inOnboarding}
          snapshot={snapshot}
          blockingView={blockingView}
          onHoldOnboarding={setOnboardingHeld}
          onExitComplete={() => setSplashDone(true)}
        />
      ) : null}
    </>
  );
}
