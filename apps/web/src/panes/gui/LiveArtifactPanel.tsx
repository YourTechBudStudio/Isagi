import {
  ArrowLeft,
  Check,
  CodeXml,
  Copy,
  Keyboard,
  RotateCw,
  SquareArrowOutUpRight,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import type { BrowserTargetId } from '@isagi/shared/contracts';

import { Tooltip } from '../../components/Tooltip.js';
import { artifactCopy as copy, browserCopy } from '../../copy/index.js';
import { useClipboardCopy } from '../../hooks/useClipboardCopy.js';
import { addressParts, editableAddress } from '../../lib/browser/address.js';
import {
  goBackBrowserTarget,
  navigateBrowserTarget,
  reloadBrowserTarget,
} from '../../lib/browser/queries.js';
import type { BrowserStreamStateMessage } from '../../lib/browser/stream-client.js';
import { useShellKind } from '../../lib/shell/index.js';
import { useAppRun, type AppRun } from '../../lib/state/registry.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import { BrowserFailurePanel } from '../browser/BrowserFailurePanel.js';
import { BrowserView } from '../browser/BrowserView.js';
import type { PageTouchOptions } from '../browser/touch/usePageTouch.js';
import { ArtifactRecovery, RawArtifact } from './artifact-parts.js';
import type { ArtifactPanelProps } from './ArtifactPanel.js';
import { SidebarErrorBanner, SidebarHeader } from './sidebar-parts.js';
import { useArtifactLoad } from './useArtifactLoad.js';
import { useSidebarPage } from './useSidebarPage.js';

const withoutFragment = (url: string) => url.replace(/#.*$/, '');

/**
 * An HTML file or web page as a live page, with one row of controls. Anything more is one step away in a full surface.
 * Raw hides the page instead of closing it, and always shows the file the chat linked, wherever the page went.
 */
export function LiveArtifactPanel({
  worktreeId,
  artifact,
  fragment,
  onClose,
  readArtifact,
}: ArtifactPanelProps) {
  const run = useAppRun();
  const { page, open, onConnected, onGone, promote, promoting, promoteError } = useSidebarPage({
    worktreeId,
    artifact,
    fragment,
  });
  const targetId = page.status === 'open' ? page.targetId : null;
  const [live, setLive] = useState<{
    readonly targetId: BrowserTargetId;
    readonly state: BrowserStreamStateMessage;
  } | null>(null);
  const state = live !== null && live.targetId === targetId ? live.state : null;
  const [actionError, setActionError] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  const source = useArtifactLoad(artifact, readArtifact);
  const clipboard = useClipboardCopy();
  const phone = useShellKind() === 'phone';
  const [openKeyboard, setOpenKeyboard] = useState<(() => void) | null>(null);
  const touch = useMemo(
    (): PageTouchOptions | undefined =>
      phone
        ? {
            zoomable: false,
            reserve: 0,
            onKeyboardOffer: (offered) => setOpenKeyboard(() => offered),
          }
        : undefined,
    [phone],
  );

  const { refresh: readSource } = source;
  useEffect(() => {
    if (raw) readSource();
  }, [raw, readSource]);

  const isFile = artifact.source === 'file';
  const url = state?.url ?? (page.status === 'open' ? page.url : null);
  const address = url === null ? artifact.location : editableAddress(url);
  const parts = addressParts(url ?? artifact.location);
  const isLoading = page.status === 'opening' || state?.isLoading === true;

  const act = (request: Parameters<AppRun>[0]) => {
    setActionError(null);
    void run(request).catch((error: unknown) => setActionError(formatRuntimeError(error)));
  };
  const navigationError = state?.navigationError ?? null;
  const fileIsMissing =
    isFile &&
    page.status === 'open' &&
    navigationError !== null &&
    navigationError.errorText.includes('ERR_FILE_NOT_FOUND') &&
    withoutFragment(navigationError.url) === withoutFragment(page.url);
  const reload = () => {
    if (raw) source.refresh();
    if (targetId === null) void open();
    else if (navigationError !== null && !fileIsMissing) {
      act(navigateBrowserTarget(targetId, { url: navigationError.url }));
    } else act(reloadBrowserTarget(targetId, false));
  };
  const openSurface = () => {
    setActionError(null);
    void promote().then((moved) => {
      if (moved) onClose();
    });
  };

  const copyLabel =
    clipboard.state === 'copied'
      ? copy.copied
      : clipboard.state === 'failed'
        ? copy.copyFailed
        : address.startsWith('/')
          ? copy.copyPath
          : copy.copyUrl;

  return (
    <div className="side-main art-panel" data-artifact-page={page.status}>
      <div className="relative flex-none">
        <SidebarHeader
          leading={
            <span className="-ml-1 flex flex-none items-center">
              {state?.canGoBack === true && targetId !== null ? (
                <IconButton label={copy.back} onClick={() => act(goBackBrowserTarget(targetId))}>
                  <ArrowLeft size={14} strokeWidth={1.8} />
                </IconButton>
              ) : null}
              <IconButton label={copy.reload} onClick={reload}>
                <RotateCw size={13} strokeWidth={1.8} />
              </IconButton>
            </span>
          }
          title={
            // A file's path loses its start when it is too long, never the file name.
            <span
              title={address}
              data-artifact-address={address}
              className={`block truncate font-mono text-[11.5px] font-normal text-fg-muted ${
                address.startsWith('/') ? 'text-left [direction:rtl]' : ''
              }`}
            >
              <bdi dir="ltr">
                {parts.before}
                {parts.emphasis}
                {parts.after}
              </bdi>
            </span>
          }
          actions={
            <div className="side-head-actions gap-0!">
              {openKeyboard ? (
                <IconButton label={browserCopy.toolbar.openKeyboard} onClick={openKeyboard}>
                  <Keyboard size={14} strokeWidth={1.8} />
                </IconButton>
              ) : null}
              {isFile ? (
                <IconButton label={copy.raw} pressed={raw} onClick={() => setRaw(!raw)}>
                  <CodeXml size={14} strokeWidth={1.8} />
                </IconButton>
              ) : null}
              <IconButton label={copyLabel} onClick={() => clipboard.copy(address)}>
                {clipboard.state === 'copied' ? (
                  <Check size={13} className="text-green" />
                ) : clipboard.state === 'failed' ? (
                  <TriangleAlert size={13} className="text-amber" />
                ) : (
                  <Copy size={13} strokeWidth={1.8} />
                )}
              </IconButton>
              <IconButton label={copy.openInNewSurface} disabled={promoting} onClick={openSurface}>
                <SquareArrowOutUpRight size={13} strokeWidth={1.8} />
              </IconButton>
            </div>
          }
          onClose={onClose}
        />
        {isLoading ? (
          <span aria-hidden className="command-sweep command-sweep-pinned" data-artifact-loading />
        ) : null}
      </div>
      <SidebarErrorBanner error={promoteError ?? actionError} />
      {raw ? <RawArtifact artifact={artifact} load={source.load} onRetry={reload} /> : null}
      {/* Hidden rather than unmounted, so Raw and back keeps the page as it was. A right-click is the page's. */}
      <div
        className={`relative min-h-0 flex-1 ${raw ? 'hidden' : ''}`}
        onContextMenu={(event) => event.stopPropagation()}
      >
        {page.status === 'open' ? (
          <BrowserView
            key={page.targetId}
            targetId={page.targetId}
            initialUrl={page.url}
            paused={raw}
            touch={touch}
            onStateChange={(next) => {
              setLive({ targetId: page.targetId, state: next });
              onConnected();
            }}
            onTargetGone={() => onGone(page.targetId)}
            onRestartTarget={open}
            onRetryNavigation={reload}
          />
        ) : null}
        {page.status === 'browser_failed' ? (
          <BrowserFailurePanel failure={page.failure} onRetry={reload} />
        ) : null}
        {page.status === 'failed' || fileIsMissing ? (
          <div className="absolute inset-0 z-20 flex bg-canvas">
            <ArtifactRecovery
              artifact={artifact}
              failure={page.status === 'failed' ? page.failure : { kind: 'not_found' }}
              onRetry={reload}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function IconButton({
  label,
  pressed,
  disabled = false,
  onClick,
  children,
}: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip label={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
        className="side-close flex-none disabled:opacity-35 aria-pressed:bg-blue/10! aria-pressed:text-blue!"
      >
        {children}
      </button>
    </Tooltip>
  );
}
