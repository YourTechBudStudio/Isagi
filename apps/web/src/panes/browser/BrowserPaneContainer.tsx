import { useMemo, useState, type ReactElement } from 'react';

import type { BrowserSessionMetadata, SurfaceDetail, SurfacePane } from '@isagi/shared/contracts';

import {
  goBackBrowserTarget,
  goForwardBrowserTarget,
  navigateBrowserTarget,
  releaseBrowserControl,
  reloadBrowserTarget,
  respondBrowserControlRequest,
  restartBrowserTarget,
  setBrowserDevicePreset,
  takeBrowserControl,
} from '../../lib/browser/queries.js';
import { useAppRun } from '../../lib/state/registry.js';
import { commitLaunchSessionSuccess } from '../../lib/workspace/commits.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import { usePaneChromeActions } from '../chrome/usePaneChromeActions.js';
import { BrowserPane, type BrowserPageActions } from './BrowserPane.js';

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
  const [error, setError] = useState<string | null>(null);
  const chrome = usePaneChromeActions({
    worktreeId: surface.worktreeId,
    surfaceId: surface.id,
    paneId: pane.id,
  });
  const { id: browserSessionId, targetId } = browserSession;

  const page = useMemo((): BrowserPageActions => {
    const run = async (request: Parameters<typeof runApp>[0]): Promise<boolean> => {
      setError(null);
      try {
        await runApp(request);
        return true;
      } catch (cause: unknown) {
        setError(formatRuntimeError(cause));
        return false;
      }
    };
    return {
      navigate: (url) => run(navigateBrowserTarget(targetId, { url })),
      back: () => void run(goBackBrowserTarget(targetId)),
      forward: () => void run(goForwardBrowserTarget(targetId)),
      reload: (hard) => void run(reloadBrowserTarget(targetId, hard)),
      restart: async () => {
        await run(restartBrowserTarget(targetId, surface.id));
      },
      setDevice: async (input) => {
        await run(setBrowserDevicePreset(targetId, input));
      },
      takeControl: () => void run(takeBrowserControl(browserSessionId)),
      releaseControl: () => void run(releaseBrowserControl(browserSessionId)),
      respondControlRequest: (requestId, decision) =>
        run(respondBrowserControlRequest(browserSessionId, requestId, { decision })),
      openPopup: (placement) => {
        void runApp(commitLaunchSessionSuccess(placement));
      },
    };
  }, [runApp, surface.id, browserSessionId, targetId]);

  return (
    <BrowserPane
      title={pane.title}
      browserSession={browserSession}
      surfaceId={surface.id}
      paneId={pane.id}
      focused={focused}
      onFocus={onFocus}
      page={page}
      error={error}
      chrome={chrome}
    />
  );
}
