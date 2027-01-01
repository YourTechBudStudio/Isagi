import { useAtomValue } from '@effect/atom-react';
import { useEffect, type ReactNode } from 'react';

import type { TerminalSettings } from '@isagi/shared/contracts';

import { zenAtom } from '../../lib/workspace/store.js';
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
 * The workspace on a desktop (the "rail-spine" composition): once at least one project is
 * configured, the Rail is a continuous navigation spine on the left; the work area fills the rest.
 * Before then, the work area owns the full width so the first-run empty state is visually centered.
 * Under both runs the Global Status Bar, full width (commands, account quotas, branch), hidden in
 * zen like the rest of the chrome.
 */
export function DesktopShell({
  gate,
  terminalSettings,
  hasConfiguredProjects,
}: {
  /** What stands in for the workspace until it can be shown. */
  readonly gate: ReactNode;
  /** Set once the workspace can be shown. */
  readonly terminalSettings: TerminalSettings | null;
  readonly hasConfiguredProjects: boolean;
}) {
  const zen = useAtomValue(zenAtom);

  // Ask the optional host shell to quiet native chrome in zen. Browser-hosted
  // web builds simply do not provide this bridge.
  useEffect(() => {
    void window.isagi?.setHostChromeVisible?.(!zen);
  }, [zen]);

  // Zen: Esc exits (see `useZenEscape`); a provisional Mod+. toggles it.
  useZenEscape();
  useZenToggleShortcut();

  return (
    <>
      <div className="relative z-1 grid h-screen grid-rows-[minmax(0,1fr)_auto]">
        <div
          className={`relative grid min-h-0 ${
            hasConfiguredProjects ? 'grid-cols-[236px_1fr]' : 'grid-cols-1'
          }`}
        >
          {!hasConfiguredProjects && <FirstRunDragRegion />}
          {terminalSettings ? (
            <TerminalPresentationProvider settings={terminalSettings}>
              {hasConfiguredProjects && <Rail />}
              <WorkArea />
            </TerminalPresentationProvider>
          ) : (
            gate
          )}
        </div>
        {terminalSettings && !zen && <StatusStrip />}
      </div>
      <CommandPalette />
    </>
  );
}
