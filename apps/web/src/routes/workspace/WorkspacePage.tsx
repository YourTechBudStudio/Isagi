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
import { activePaneBySurfaceAtom, zenAtom } from '../../lib/workspace/store.js';
import { TerminalPresentationProvider } from '../../lib/workspace/terminal-presentation/TerminalPresentationProvider.js';
import { CommandPalette } from './CommandPalette.js';
import { Rail } from './Rail.js';
import { StatusStrip } from './StatusStrip.js';
import { useZenEscape, useZenToggleShortcut } from './useZenEscape.js';
import { WorkArea } from './WorkArea.js';

function FirstRunDragRegion() {
  return (
    <div
      aria-hidden="true"
      className="absolute inset-x-0 top-0 z-10 h-(--isagi-rail-top-inset,2.5rem) [-webkit-app-region:drag]"
    />
  );
}

/**
 * The workspace shell — Isagi's single primary surface.
 *
 * Layout (the "rail-spine" composition): once at least one project is
 * configured, the Rail is a continuous navigation spine on the left; the work
 * area fills the rest. Before then, the work area owns the full width so the
 * first-run empty state is visually centered. Under both runs the Global Status
 * Bar, full width (commands, account quotas, branch), hidden in zen like the
 * rest of the chrome.
 */
function WorkspaceBootSurface() {
  return (
    <main className="canvas-atmosphere grid h-screen place-items-center p-6">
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
    <main className="canvas-atmosphere grid h-screen place-items-center p-6">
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
  const zen = useAtomValue(zenAtom);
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
  const workspaceReady =
    workspace.data !== undefined &&
    clientSettings.data !== undefined &&
    !workspaceErrorIsFatal &&
    !settingsErrorIsFatal;

  useWorkspaceSelectionSync();
  usePersistActiveContextSelection();
  // The runtime-events connection lives while the workspace is shown; unmounting closes it.
  useAtomMount(runtimeConnectionAtom);
  // Recorded for the page: a later sign-out shows the expiry screen before the sign-in view.
  useEffect(() => {
    registry.set(workbenchShownAtom, true);
  }, [registry]);

  // Ask the optional host shell to quiet native chrome in zen. Browser-hosted
  // web builds simply do not provide this bridge.
  useEffect(() => {
    void window.isagi?.setHostChromeVisible?.(!zen);
  }, [zen]);

  // Zen: Esc exits (see `useZenEscape`); a provisional Mod+. toggles it.
  useZenEscape();
  useZenToggleShortcut();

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

  return (
    <MotionConfig reducedMotion="user" transition={{ duration: DURATION.ui, ease: EASE_EXPO }}>
      <TooltipDelayProvider>
        <>
          <div className="relative z-1 grid h-screen grid-rows-[minmax(0,1fr)_auto]">
            <div
              className={`relative grid min-h-0 ${
                hasConfiguredProjects ? 'grid-cols-[236px_1fr]' : 'grid-cols-1'
              }`}
            >
              {!hasConfiguredProjects && <FirstRunDragRegion />}
              {(workspace.isPending && !workspace.data) ||
              (clientSettings.isPending && !clientSettings.data) ? (
                <WorkspaceBootSurface />
              ) : workspaceErrorIsFatal || settingsErrorIsFatal ? (
                <WorkspaceRuntimeError
                  error={formatRuntimeError(workspace.error ?? clientSettings.error)}
                />
              ) : !clientSettings.data ? (
                <WorkspaceBootSurface />
              ) : (
                <TerminalPresentationProvider settings={clientSettings.data.terminal}>
                  {hasConfiguredProjects && <Rail />}
                  <WorkArea />
                </TerminalPresentationProvider>
              )}
            </div>
            {workspaceReady && !zen && <StatusStrip />}
          </div>
          <CommandPalette />
        </>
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
