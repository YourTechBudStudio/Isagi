import { PanelBottom, PanelRight, X } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';

import type { AppearanceTheme } from '@isagi/shared/contracts';

import { browserCopy } from '../../copy/index.js';
import { useDocumentTheme } from '../../lib/appearance/theme.js';
import { devToolsUrl, storeDevToolsTheme } from '../../lib/browser/devtools.js';
import { isMacPlatform } from '../../lib/platform.js';
import { attachShortcutSource } from '../../lib/shortcuts/index.js';
import { ToolButton } from './ToolButton.js';

type Side = 'bottom' | 'right';

/** Under this pane width a right dock leaves neither side usable, so DevTools sits at the bottom. */
const RIGHT_DOCK_MIN = 560;
/** Smallest page and DevTools sizes in pixels, and the share of the pane DevTools starts with. */
const LIMITS = {
  bottom: { page: 140, tools: 120, initial: 0.4 },
  right: { page: 240, tools: 300, initial: 0.5 },
} as const;
const KEY_STEP = 16;

const copy = browserCopy.devTools;

/**
 * The page and, while open, Chrome's DevTools docked beside it. Moving DevTools only changes the flex direction, so
 * its frame never remounts and the DevTools session survives. Where it docks and each side's size belong to this pane.
 */
export function DevToolsSplit({
  open,
  targetId,
  frameRef,
  onClose,
  onActivate,
  children,
}: {
  readonly open: boolean;
  /** The page's Chromium window; `null` while there is none, as after a crash. */
  readonly targetId: string | null;
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
  readonly onClose: () => void;
  /** Promotes the pane because the user entered DevTools; `null` when there is nothing to promote. */
  readonly onActivate: (() => void) | null;
  readonly children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [preferred, setPreferred] = useState<Side>('right');
  const [shares, setShares] = useState<Record<Side, number>>({
    bottom: LIMITS.bottom.initial,
    right: LIMITS.right.initial,
  });
  const theme = useDocumentTheme();

  useLayoutEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    const read = () => setBox({ width: element.clientWidth, height: element.clientHeight });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const canDockRight = box.width >= RIGHT_DOCK_MIN;
  const side: Side = preferred === 'right' && canDockRight ? 'right' : 'bottom';
  const bottom = side === 'bottom';
  const total = bottom ? box.height : box.width;
  const limits = LIMITS[side];
  const largest = Math.max(limits.tools, total - limits.page);
  const clamp = (pixels: number) => Math.max(limits.tools, Math.min(largest, pixels));
  const size = clamp(total * shares[side]);
  const setShare = (share: number) => setShares((current) => ({ ...current, [side]: share }));
  const resize = (pixels: number) => {
    if (total > 0) setShare(clamp(pixels) / total);
  };

  return (
    <div
      ref={boxRef}
      data-browser-dock={open ? side : undefined}
      className={`flex min-h-0 flex-1 ${bottom ? 'flex-col' : 'flex-row'}`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      {open ? (
        <>
          <div
            role="slider"
            tabIndex={0}
            aria-label={copy.resize}
            aria-orientation={bottom ? 'vertical' : 'horizontal'}
            aria-valuemin={limits.tools}
            aria-valuemax={Math.round(largest)}
            aria-valuenow={Math.round(size)}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const rect = boxRef.current?.getBoundingClientRect();
              if (!rect || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
              resize(bottom ? rect.bottom - event.clientY : rect.right - event.clientX);
            }}
            onDoubleClick={() => setShare(limits.initial)}
            onKeyDown={(event) => {
              if (event.key === (bottom ? 'ArrowUp' : 'ArrowLeft')) resize(size + KEY_STEP);
              else if (event.key === (bottom ? 'ArrowDown' : 'ArrowRight')) resize(size - KEY_STEP);
              else return;
              event.preventDefault();
            }}
            className={`relative z-10 flex-none touch-none bg-line/30 outline-none hover:bg-blue/60 focus-visible:bg-blue/60 active:bg-blue/70 ${
              bottom ? 'h-px cursor-row-resize' : 'w-px cursor-col-resize'
            }`}
          >
            {/* The grab area is wider than the line it sits on. */}
            <span
              className={`absolute ${bottom ? 'inset-x-0 -inset-y-1' : '-inset-x-1 inset-y-0'}`}
            />
          </div>
          <div
            data-browser-devtools
            className="flex min-h-0 min-w-0 flex-none flex-col"
            style={bottom ? { height: size } : { width: size }}
          >
            <div className="flex h-7 flex-none items-center gap-0.5 border-b border-line/15 pr-2 pl-3">
              <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-fg-subtle">
                {copy.title}
              </span>
              {bottom ? (
                <ToolButton
                  label={canDockRight ? copy.toRight : copy.tooNarrow}
                  disabled={!canDockRight}
                  onClick={() => setPreferred('right')}
                >
                  <PanelRight size={13} />
                </ToolButton>
              ) : (
                <ToolButton label={copy.toBottom} onClick={() => setPreferred('bottom')}>
                  <PanelBottom size={13} />
                </ToolButton>
              )}
              <ToolButton label={copy.close} onClick={onClose}>
                <X size={13} />
              </ToolButton>
            </div>
            {targetId === null ? (
              <p className="p-3 font-mono text-[10.5px] text-fg-subtle">{copy.waiting}</p>
            ) : (
              <DevToolsFrame
                // DevTools reads its theme once, at load, and stays bound to one window.
                key={`${theme}:${targetId}`}
                targetId={targetId}
                theme={theme}
                frameRef={frameRef}
                onActivate={onActivate}
              />
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

/** Chrome's own DevTools, served through the runtime on Isagi's origin (`browser/devtools-proxy.ts` there). */
function DevToolsFrame({
  targetId,
  theme,
  frameRef,
  onActivate,
}: {
  readonly targetId: string;
  readonly theme: AppearanceTheme;
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
  readonly onActivate: (() => void) | null;
}) {
  // The theme has to be stored before DevTools starts loading, so the address is set here and not in the markup.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame || frame.src) return;
    storeDevToolsTheme(theme);
    frame.src = devToolsUrl(targetId, window.location);
  }, [frameRef, targetId, theme]);

  // A click inside the frame never bubbles into our document; losing focus to the frame is what we can see. As for the
  // editor's frame, that is when this pane becomes the active one.
  useEffect(() => {
    if (!onActivate) return;
    const onWindowBlur = () => {
      if (document.activeElement === frameRef.current) onActivate();
    };
    window.addEventListener('blur', onWindowBlur);
    return () => window.removeEventListener('blur', onWindowBlur);
  }, [frameRef, onActivate]);

  // Every load is a fresh document, and its listeners go with the one before.
  const detach = useRef<(() => void) | null>(null);
  useEffect(() => () => release(detach), []);
  const onLoad = () => {
    release(detach);
    const frameWindow = frameRef.current?.contentWindow;
    if (!frameWindow) return;
    try {
      const detachShortcuts = attachShortcutSource(frameWindow);
      const detachWindowKeys = keepWindowKeysInside(frameWindow);
      detach.current = () => {
        detachShortcuts();
        detachWindowKeys();
      };
    } catch (error) {
      console.warn('[browser] app shortcuts are unavailable inside DevTools', error);
    }
  };

  return (
    <iframe
      ref={frameRef}
      title={copy.title}
      allow=""
      referrerPolicy="no-referrer"
      onLoad={onLoad}
      {...(onActivate ? { onFocus: onActivate } : {})}
      className="block min-h-0 w-full flex-1 border-0"
    />
  );
}

function release(detach: RefObject<(() => void) | null>) {
  try {
    detach.current?.();
  } catch {
    // Best-effort: the document it was attached to may already be gone.
  }
  detach.current = null;
}

/**
 * Keeps Close Window and Reload, pressed inside DevTools, from reaching the desktop's menu or the browser, where they
 * would close or reload all of Isagi. Only the default is cancelled: DevTools still gets the key, and answers Reload by
 * reloading the inspected page.
 */
function keepWindowKeysInside(frameWindow: Window): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    const mod = isMacPlatform() ? event.metaKey : event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod && !event.altKey && (key === 'r' || (key === 'w' && !event.shiftKey))) {
      event.preventDefault();
    }
  };
  frameWindow.addEventListener('keydown', onKeyDown, true);
  return () => frameWindow.removeEventListener('keydown', onKeyDown, true);
}
