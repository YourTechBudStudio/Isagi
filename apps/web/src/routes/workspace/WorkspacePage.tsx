import { useAtomMount, useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { MotionConfig } from 'motion/react';
import { useEffect } from 'react';

import { EmptyState } from '../../components/EmptyState.js';
import { TooltipDelayProvider } from '../../components/Tooltip.js';
import { workspaceBootCopy } from '../../copy/index.js';
import { workbenchShownAtom } from '../../lib/auth/state.js';
import { clientSettingsAtom } from '../../lib/client-settings/queries.js';
import { useFluidcastPresentation } from '../../lib/fluidcast/presentation.js';
import { EASE_EXPO, DURATION } from '../../lib/motion.js';
import {
  useCommandDispatcher,
  useDispatchedCommandErrorHandler,
} from '../../lib/palette/dispatcher.js';
import { paletteAtom, paletteSelectors } from '../../lib/palette/store.js';
import { useShellKind } from '../../lib/shell/index.js';
import { useShortcut } from '../../lib/shortcuts/index.js';
import { useRegistry } from '../../lib/state/registry.js';
import { queryError } from '../../lib/state/result.js';
import {
  useWorkspace,
  usePersistActiveContextSelection,
  useWorkspaceSelectionSync,
} from '../../lib/workspace/hooks.js';
import { paneDeleteKey, useRunDelete } from '../../lib/workspace/pending-deletes.js';
import { formatRuntimeError, useWorkspaceResult } from '../../lib/workspace/queries.js';
import { runtimeConnectionAtom } from '../../lib/workspace/runtime-events.js';
import { activePaneBySurfaceAtom } from '../../lib/workspace/store.js';
import { DesktopShell } from './DesktopShell.js';
import { PhoneShell } from './phone/PhoneShell.js';

function WorkspaceBootSurface() {
  return (
    <main className="canvas-atmosphere grid h-screen place-items-center p-6 phone:h-full">
      <EmptyState
        title={workspaceBootCopy.restoring.title}
        body={workspaceBootCopy.restoring.body}
        aside={workspaceBootCopy.restoring.aside}
      />
    </main>
  );
}

function WorkspaceRuntimeError({ error }: { error: string }) {
  return (
    <main className="canvas-atmosphere grid h-screen place-items-center p-6 phone:h-full">
      <EmptyState
        halo="error"
        title={workspaceBootCopy.runtimeConnectionFailed.title}
        body={workspaceBootCopy.runtimeConnectionFailed.body}
      >
        <p className="mt-0.5 max-w-full rounded-sm border border-error/24 bg-error/8 px-3 py-2 font-mono text-[12px] text-error">
          {error}
        </p>
      </EmptyState>
    </main>
  );
}

export function WorkspacePage() {
  const registry = useRegistry();
  const workspace = useWorkspaceResult();
  const clientSettings = useClientSettings();
  const { activeSurface, activeWorktreeId } = useWorkspace();
  const dispatchCommand = useCommandDispatcher();
  const onDispatchError = useDispatchedCommandErrorHandler();
  const activePaneBySurfaceId = useAtomValue(activePaneBySurfaceAtom);
  const runDelete = useRunDelete();
  const workspaceErrorIsFatal = workspace.error !== null && workspace.data === undefined;
  const settingsErrorIsFatal = Boolean(clientSettings.error && !clientSettings.data);
  const hasConfiguredProjects =
    !workspaceErrorIsFatal && (workspace.data?.projects.length ?? 0) > 0;
  const paletteOpen = useAtomValue(paletteAtom, paletteSelectors.open);
  const shell = useShellKind();

  useWorkspaceSelectionSync();
  usePersistActiveContextSelection();
  // The runtime-events connection lives while the workspace is shown; unmounting closes it.
  useAtomMount(runtimeConnectionAtom);
  // Recorded for the page: a later sign-out shows the expiry screen before the sign-in view.
  useEffect(() => {
    registry.set(workbenchShownAtom, true);
  }, [registry]);

  // Pauses the Fluidcast sessions that leave the active surface. Lives here, outside `WorkArea`,
  // so a pane's mount or unmount never decides visibility.
  useFluidcastPresentation(activeSurface?.id ?? null);

  // Yields to editable targets and already-claimed keys (see the keymap entry), and here to the
  // open palette and to having nothing to delete.
  useShortcut('delete-active-pane', {
    enabled: () => !paletteOpen && Boolean(activeSurface),
    run: () => {
      if (!activeSurface) {
        return;
      }
      // The shortcut has no affordance of its own, so it reports through the
      // target pane's action cluster, which pins to full opacity while a delete runs.
      // That needs the pane id up front; when nothing is stored the command
      // still resolves its own target, it just runs without the local indicator.
      const activePaneId = activePaneBySurfaceId[activeSurface.id];
      if (activePaneId === undefined || activeWorktreeId === null) {
        void dispatchCommand('delete-active-pane').catch(onDispatchError);
        return;
      }
      runDelete({
        key: paneDeleteKey(activePaneId),
        origin: 'pane',
        commandId: 'delete-active-pane',
        surfaceId: activeSurface.id,
        values: {
          worktreeId: String(activeWorktreeId),
          surfaceId: String(activeSurface.id),
          paneId: String(activePaneId),
        },
      });
    },
  });

  const loading =
    (workspace.isPending && !workspace.data) || (clientSettings.isPending && !clientSettings.data);
  const failed = workspaceErrorIsFatal || settingsErrorIsFatal;
  const terminalSettings = loading || failed ? null : (clientSettings.data?.terminal ?? null);
  const gate =
    failed && !loading ? (
      <WorkspaceRuntimeError error={formatRuntimeError(workspace.error ?? clientSettings.error)} />
    ) : (
      <WorkspaceBootSurface />
    );

  return (
    <MotionConfig reducedMotion="user" transition={{ duration: DURATION.ui, ease: EASE_EXPO }}>
      <TooltipDelayProvider>
        {shell === 'phone' ? (
          <PhoneShell gate={gate} terminalSettings={terminalSettings} />
        ) : (
          <DesktopShell
            gate={gate}
            terminalSettings={terminalSettings}
            hasConfiguredProjects={hasConfiguredProjects}
          />
        )}
      </TooltipDelayProvider>
    </MotionConfig>
  );
}

/** The client settings read, with the old query-result shape this page branches on. */
function useClientSettings() {
  const result = useAtomValue(clientSettingsAtom);
  return {
    data: Option.getOrUndefined(AsyncResult.value(result)),
    isPending: result._tag === 'Initial',
    error: queryError(result),
  };
}
