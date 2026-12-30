import { PanelBottom, PanelRight, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';

import type { BrowserSessionMetadata } from '@isagi/shared/contracts';

import { ContextMenu } from '../../components/ContextMenu.js';
import { PaneActionCluster } from '../../components/PaneActionCluster.js';
import { ToolIconTile } from '../../components/ToolIcons.js';
import { browserCopy } from '../../copy/index.js';
import { pendingAddressFocusPaneIdAtom } from '../../lib/browser/queries.js';
import type { BrowserStreamStateMessage } from '../../lib/browser/stream-client.js';
import { useRegistry } from '../../lib/state/registry.js';
import { usePaneFocusTarget } from '../../lib/workspace/activation.js';
import type { DeleteOrigin } from '../../lib/workspace/pending-deletes.js';
import { BrowserView, type BrowserViewFailure } from './BrowserView.js';

export interface BrowserPaneActions {
  readonly onSplitRight: () => void;
  readonly onSplitDown: () => void;
  readonly onDelete: (origin: DeleteOrigin) => void;
  readonly locked: boolean;
  readonly menuDeletePending: boolean;
  readonly clusterDeletePending: boolean;
  readonly deleteError: string | null;
  readonly onDeleteResultDismissed: () => void;
}

/**
 * Temporary Phase 3 browser pane: normal pane header with a plain address input beneath it.
 * Replaced by the approved one-row toolbar, device mode, and docked DevTools in Phase 4.
 */
export function BrowserPane({
  title,
  browserSession,
  surfaceId,
  paneId,
  focused,
  onFocus,
  onNavigate,
  onRestart,
  onRetryNavigation,
  navigationError,
  actions,
}: {
  readonly title: string;
  readonly browserSession: BrowserSessionMetadata;
  readonly surfaceId: number;
  readonly paneId: number;
  readonly focused: boolean;
  readonly onFocus: () => void;
  readonly onNavigate: (url: string) => Promise<boolean> | boolean;
  readonly onRestart: () => Promise<void> | void;
  readonly onRetryNavigation?: (url: string) => void;
  readonly navigationError: string | null;
  readonly actions: BrowserPaneActions;
}): ReactElement {
  const registry = useRegistry();
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const browserInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [liveState, setLiveState] = useState<BrowserStreamStateMessage | null>(null);
  const [addressDraft, setAddressDraft] = useState(browserSession.lastUrl ?? '');
  const [addressEditing, setAddressEditing] = useState(false);

  const displayedUrl = liveState ? liveState.url : browserSession.lastUrl;

  useEffect(() => {
    if (!addressEditing && navigationError === null) {
      setAddressDraft(displayedUrl ?? '');
    }
  }, [displayedUrl, addressEditing, navigationError]);

  const focusPane = useCallback(() => {
    const pendingId = registry.get(pendingAddressFocusPaneIdAtom);
    if (pendingId === paneId || displayedUrl === null) {
      if (pendingId === paneId) {
        registry.set(pendingAddressFocusPaneIdAtom, null);
      }
      const input = addressInputRef.current;
      if (input) {
        input.focus();
        input.select();
        return;
      }
    }
    browserInputRef.current?.focus({ preventScroll: true });
  }, [registry, paneId, displayedUrl]);

  usePaneFocusTarget({
    surfaceId,
    paneId,
    priority: 10,
    focus: focusPane,
  });

  // Also consume `pendingAddressFocusPaneIdAtom` on initial mount when already focused.
  useEffect(() => {
    if (!focused) return;
    if (registry.get(pendingAddressFocusPaneIdAtom) === paneId) {
      registry.set(pendingAddressFocusPaneIdAtom, null);
      const input = addressInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    }
  }, [focused, paneId, registry]);

  const handleAddressSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = addressDraft.trim();
    if (!trimmed) return;
    void Promise.resolve(onNavigate(trimmed)).then((ok) => {
      if (ok) {
        setAddressEditing(false);
        browserInputRef.current?.focus({ preventScroll: true });
      } else {
        setAddressDraft(trimmed);
        setAddressEditing(true);
      }
    });
  };

  const projectionFailure: BrowserViewFailure | null = browserSession.failureReason
    ? {
        code:
          browserSession.failureReason === 'browser_unavailable'
            ? 'browser_unavailable'
            : browserSession.failureReason === 'chromium_crashed'
              ? 'chromium_crashed'
              : browserSession.failureReason === 'launch_failed'
                ? 'browser_launch_failed'
                : 'browser_host_setup_required',
        reason: browserSession.failureReason,
        missingLibraries: browserSession.missingLibraries,
        diagnostic: browserSession.failureDiagnostic,
      }
    : null;

  const menuItems = [
    {
      label: 'Split Right',
      icon: PanelRight,
      disabled: actions.locked,
      onSelect: actions.onSplitRight,
    },
    {
      label: 'Split Down',
      icon: PanelBottom,
      disabled: actions.locked,
      onSelect: actions.onSplitDown,
    },
    {
      label: 'Delete pane',
      icon: Trash2,
      danger: true,
      keepsMenuOpen: true,
      pending: actions.menuDeletePending,
      disabled: actions.locked,
      onSelect: () => actions.onDelete('menu'),
    },
  ];

  const headerTitle =
    (liveState?.title ?? browserSession.title ?? title) || browserCopy.paneTitleFallback;

  return (
    <div
      data-pane-kind="browser_session"
      data-browser-target={browserSession.targetId}
      onMouseDown={onFocus}
      className={`flex h-full w-full flex-col overflow-hidden rounded-md border bg-canvas transition-colors duration-micro ease-expo ${
        focused ? 'border-line/50' : 'border-line/25'
      }`}
    >
      <ContextMenu
        items={menuItems}
        error={actions.deleteError}
        onResultDismissed={actions.onDeleteResultDismissed}
      >
        <div className="flex h-8 flex-none items-center justify-between gap-2 border-b border-line/25 bg-elevated/60 px-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <ToolIconTile tool="browser" />
            <span className="truncate text-[12px] font-medium text-fg">{headerTitle}</span>
          </div>
          <PaneActionCluster
            onSplitRight={actions.onSplitRight}
            onSplitDown={actions.onSplitDown}
            onDelete={() => actions.onDelete('pane')}
            disabled={actions.locked}
            deletePending={actions.clusterDeletePending}
          />
        </div>
      </ContextMenu>

      <form
        onSubmit={handleAddressSubmit}
        className="flex flex-none items-center gap-1.5 border-b border-line/25 bg-elevated/35 px-2.5 py-1.5"
      >
        <input
          ref={addressInputRef}
          type="text"
          data-browser-address-input
          aria-label={browserCopy.addressBar.ariaLabel}
          placeholder={browserCopy.addressBar.placeholder}
          value={addressDraft}
          onChange={(event) => setAddressDraft(event.target.value)}
          onFocus={() => setAddressEditing(true)}
          onBlur={() => setAddressEditing(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              setAddressDraft(displayedUrl ?? '');
              setAddressEditing(false);
              browserInputRef.current?.focus({ preventScroll: true });
            }
          }}
          className="h-7 min-w-0 flex-1 rounded border border-line/30 bg-canvas px-2.5 font-mono text-[12px] text-fg placeholder:text-fg-subtle focus:border-accent/60 focus:outline-none"
        />
        <button
          type="submit"
          onMouseDown={(event) => event.preventDefault()}
          className="h-7 rounded border border-line/30 bg-elevated px-2.5 text-[11.5px] font-medium text-fg-muted transition-colors hover:bg-tint/10 hover:text-fg"
        >
          {browserCopy.addressBar.submitLabel}
        </button>
      </form>

      {navigationError !== null && (
        <div
          role="alert"
          data-browser-navigation-error
          className="flex-none border-b border-error/25 bg-error/10 px-3 py-1.5 text-[12px] text-error"
        >
          {navigationError}
        </div>
      )}

      <div className="min-h-0 flex-1">
        <BrowserView
          targetId={browserSession.targetId}
          initialUrl={browserSession.lastUrl}
          failure={projectionFailure}
          navigationError={browserSession.navigationError}
          onRestartTarget={onRestart}
          onRetryNavigation={onRetryNavigation ?? ((url) => void onNavigate(url))}
          onStateChange={setLiveState}
          onInteract={onFocus}
          inputRef={browserInputRef}
        />
      </div>
    </div>
  );
}
