import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';

import type { TerminalSettings } from '@isagi/shared/contracts';

import { phoneShellCopy } from '../../../copy/index.js';
import { usePhoneViewport } from '../../../lib/shell/index.js';
import { useRegistry } from '../../../lib/state/registry.js';
import { useWorkspace } from '../../../lib/workspace/hooks.js';
import { branchLabel } from '../../../lib/workspace/selectors.js';
import { clearSelectedCommand, openDrawer } from '../../../lib/workspace/store.js';
import { TerminalPresentationProvider } from '../../../lib/workspace/terminal-presentation/TerminalPresentationProvider.js';
import { Canvas } from '../Canvas.js';
import { CommandPalette } from '../CommandPalette.js';
import { RuntimeErrorBanner } from '../WorkArea.js';
import { WorkflowBarContainer } from '../WorkflowBarContainer.js';
import { useActivePanes } from './active-panes.js';
import { PaneActionsSheet } from './PaneActionsSheet.js';
import { PaneMapSheet } from './PaneMapSheet.js';
import { PhoneCommandsDrawer } from './PhoneCommandsDrawer.js';
import { PhoneHeader } from './PhoneHeader.js';
import { PhoneQuotasSheet } from './PhoneQuotasSheet.js';
import { PhoneSidebar } from './PhoneSidebar.js';

/**
 * The workspace on a phone: a header, the active pane full size, and everything else in a drawer or
 * a sheet over it. It fits itself to the part of the screen the keyboard leaves visible, positioned
 * with `top` because a transform would trap the fixed overlays inside it.
 */
export function PhoneShell({
  gate,
  terminalSettings,
}: {
  /** What stands in for the workspace until it can be shown. */
  readonly gate: ReactNode;
  /** Set once the workspace can be shown. */
  readonly terminalSettings: TerminalSettings | null;
}) {
  const viewport = usePhoneViewport();
  const visible = {
    '--visible-top': `${viewport.offsetTop}px`,
    '--visible-height': viewport.height === null ? '100dvh' : `${viewport.height}px`,
  } as CSSProperties;

  return (
    <div className="contents" style={visible}>
      <div
        data-phone-shell
        className={`fixed inset-x-0 top-(--visible-top) z-1 flex h-(--visible-height) flex-col overflow-hidden px-safe pt-safe ${
          viewport.keyboardOpen ? '' : 'pb-safe'
        }`}
      >
        {terminalSettings ? (
          <TerminalPresentationProvider settings={terminalSettings}>
            <PhoneWorkspace />
          </TerminalPresentationProvider>
        ) : (
          gate
        )}
      </div>
      <CommandPalette touch />
    </div>
  );
}

type OpenLayer =
  | { readonly kind: 'sidebar' }
  | { readonly kind: 'quotas' }
  /** Pane layers name their pane, so one never carries over to the next pane. */
  | { readonly kind: 'map' | 'actions'; readonly paneId: number };

function PhoneWorkspace() {
  const registry = useRegistry();
  const {
    projects,
    selectedProjectId,
    activeWorktree,
    activeMissingProject,
    activeSurface,
    error,
  } = useWorkspace();
  const panes = useActivePanes(activeSurface?.id ?? null);
  const panesRef = useRef<HTMLDivElement>(null);
  const [layer, setLayer] = useState<OpenLayer | null>(null);
  // Each layer closes only itself: a sheet still leaving must not take the next one with it.
  const closeLayer = useCallback(
    (kind: OpenLayer['kind']) => setLayer((current) => (current?.kind === kind ? null : current)),
    [],
  );
  const closeSidebar = useCallback(() => closeLayer('sidebar'), [closeLayer]);
  const closeQuotas = useCallback(() => closeLayer('quotas'), [closeLayer]);
  const closeMap = useCallback(() => closeLayer('map'), [closeLayer]);
  const closeActions = useCallback(() => closeLayer('actions'), [closeLayer]);

  // A pane's layer ends when the pane stops being active, or returning to it would reopen the layer.
  const activePaneId = panes?.active.id ?? null;
  useEffect(() => {
    setLayer((current) =>
      current && 'paneId' in current && current.paneId !== activePaneId ? null : current,
    );
  }, [activePaneId]);

  const project = projects.find((candidate) => candidate.id === selectedProjectId);
  const branch =
    activeWorktree && project?.status === 'present'
      ? branchLabel(activeWorktree, project.kind)
      : null;
  const openFor = (kind: 'map' | 'actions') =>
    panes !== null && layer?.kind === kind && layer.paneId === panes.active.id;
  const openPaneLayer = (kind: 'map' | 'actions') => {
    if (panes) setLayer({ kind, paneId: panes.active.id });
  };

  return (
    <>
      <PhoneHeader
        surface={activeSurface}
        panes={panes}
        fallbackTitle={
          activeWorktree?.title ?? activeMissingProject?.name ?? phoneShellCopy.sidebar
        }
        panesRef={panesRef}
        mapOpen={openFor('map')}
        onOpenSidebar={() => setLayer({ kind: 'sidebar' })}
        onOpenMap={() => openPaneLayer('map')}
        onOpenActions={() => openPaneLayer('actions')}
      />
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={panesRef} className="min-h-0 flex-1 overflow-y-auto">
          <Canvas layoutMode="single" shortcutHints={false} />
        </div>
        {error ? <RuntimeErrorBanner error={error} className="top-2" /> : null}
        <WorkflowBarContainer touch />
      </div>

      <PhoneSidebar
        open={layer?.kind === 'sidebar'}
        onClose={closeSidebar}
        onOpenCommands={() => {
          clearSelectedCommand(registry);
          openDrawer(registry);
          closeSidebar();
        }}
        onOpenQuotas={() => setLayer({ kind: 'quotas' })}
      />
      <PhoneCommandsDrawer />
      <PhoneQuotasSheet open={layer?.kind === 'quotas'} onClose={closeQuotas} />
      {panes ? (
        <>
          <PaneMapSheet
            open={openFor('map')}
            onClose={closeMap}
            panes={panes}
            projectName={project?.name ?? null}
            branch={branch}
          />
          <PaneActionsSheet
            open={openFor('actions')}
            onClose={closeActions}
            worktreeId={panes.detail.worktreeId}
            surfaceId={panes.detail.id}
            pane={panes.active}
          />
        </>
      ) : null}
    </>
  );
}
