import { useCallback, useState, type ReactElement } from 'react';

import type { BrowserSessionMetadata, SurfaceDetail, SurfacePane } from '@isagi/shared/contracts';

import { navigateBrowserTarget, restartBrowserTarget } from '../../lib/browser/queries.js';
import { useAppRun } from '../../lib/state/registry.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import { usePaneChromeActions } from '../chrome/usePaneChromeActions.js';
import { BrowserPane } from './BrowserPane.js';

export function BrowserPaneContainer({
  pane,
  browserSession,
  surface,
  focused,
  onFocus,
}: {
  readonly pane: SurfacePane;
  readonly browserSession: BrowserSessionMetadata;
  readonly surface: SurfaceDetail;
  readonly focused: boolean;
  readonly onFocus: () => void;
}): ReactElement {
  const runApp = useAppRun();
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const chrome = usePaneChromeActions({
    worktreeId: surface.worktreeId,
    surfaceId: surface.id,
    paneId: pane.id,
  });

  const onNavigate = useCallback(
    async (url: string): Promise<boolean> => {
      setNavigationError(null);
      try {
        await runApp(navigateBrowserTarget(browserSession.targetId, { url }));
        return true;
      } catch (error: unknown) {
        setNavigationError(formatRuntimeError(error));
        return false;
      }
    },
    [runApp, browserSession.targetId],
  );

  const onRestart = useCallback(async (): Promise<void> => {
    setNavigationError(null);
    try {
      await runApp(restartBrowserTarget(browserSession.targetId, surface.id));
    } catch (error: unknown) {
      setNavigationError(formatRuntimeError(error));
    }
  }, [runApp, browserSession.targetId, surface.id]);

  return (
    <BrowserPane
      title={pane.title}
      browserSession={browserSession}
      surfaceId={surface.id}
      paneId={pane.id}
      focused={focused}
      onFocus={onFocus}
      onNavigate={onNavigate}
      onRestart={onRestart}
      navigationError={navigationError}
      actions={{
        onSplitRight: chrome.onSplitRight,
        onSplitDown: chrome.onSplitDown,
        onDelete: chrome.onDelete,
        locked: chrome.locked,
        menuDeletePending: chrome.menuDeletePending,
        clusterDeletePending: chrome.clusterDeletePending,
        deleteError: chrome.deleteError,
        onDeleteResultDismissed: chrome.onDeleteResultDismissed,
      }}
    />
  );
}
