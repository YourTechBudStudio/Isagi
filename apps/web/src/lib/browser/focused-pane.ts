import type { AtomRegistry } from 'effect/reactivity';
import { Atom } from 'effect/reactivity';
import { useEffect, useRef } from 'react';

import type { BrowserTargetId } from '@isagi/shared/contracts';

import { useRegistry } from '../state/registry.js';
import { paneFocusAllowed } from '../workspace/activation.js';

/** What commands outside the pane (the palette, the desktop menu) can ask the focused browser pane to do. */
export interface BrowserPaneCommands {
  readonly toggleDevTools: () => void;
  readonly reload: (hard: boolean) => void;
  readonly back: () => void;
  readonly forward: () => void;
  readonly copyUrl: () => void;
  readonly rotateViewport: () => void;
  readonly resetViewport: () => void;
  readonly takeControl: () => void;
  readonly releaseControl: () => void;
  /** Whether the pane, its toolbar and its docked DevTools included, holds keyboard focus. */
  readonly containsActiveElement: () => boolean;
}

/** Who holds the page. An agent's browser that is still `starting` cannot be taken from it yet. */
export type BrowserPaneControl = 'human' | 'unclaimed' | 'starting' | 'driving';

export interface FocusedBrowserPane {
  readonly surfaceId: number;
  readonly paneId: number;
  readonly browserSessionId: number;
  readonly targetId: BrowserTargetId;
  /** `false` on a blank pane. */
  readonly hasPage: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly canToggleDevTools: boolean;
  /** The palette can hand the keyboard to the address bar. A phone opens its keyboard only for a tap on it. */
  readonly canFocusAddress: boolean;
  readonly devToolsOpen: boolean;
  readonly isEmulated: boolean;
  readonly control: BrowserPaneControl;
  readonly commands: BrowserPaneCommands;
}

/** The active browser pane, while one is mounted and active. */
export const focusedBrowserPaneAtom = Atom.make<FocusedBrowserPane | null>(null).pipe(
  Atom.keepAlive,
);

/** Publishes `pane` while the calling pane is the active one. */
export function useFocusedBrowserPane(pane: FocusedBrowserPane, focused: boolean): void {
  const registry = useRegistry();
  const latest = useRef(pane.commands);
  latest.current = pane.commands;
  const {
    surfaceId,
    paneId,
    browserSessionId,
    targetId,
    hasPage,
    canGoBack,
    canGoForward,
    canToggleDevTools,
    canFocusAddress,
    devToolsOpen,
    isEmulated,
    control,
  } = pane;
  useEffect(() => {
    if (!focused) return;
    const published: FocusedBrowserPane = {
      surfaceId,
      paneId,
      browserSessionId,
      targetId,
      hasPage,
      canGoBack,
      canGoForward,
      canToggleDevTools,
      canFocusAddress,
      devToolsOpen,
      isEmulated,
      control,
      commands: {
        toggleDevTools: () => latest.current.toggleDevTools(),
        reload: (hard) => latest.current.reload(hard),
        back: () => latest.current.back(),
        forward: () => latest.current.forward(),
        copyUrl: () => latest.current.copyUrl(),
        rotateViewport: () => latest.current.rotateViewport(),
        resetViewport: () => latest.current.resetViewport(),
        takeControl: () => latest.current.takeControl(),
        releaseControl: () => latest.current.releaseControl(),
        containsActiveElement: () => latest.current.containsActiveElement(),
      },
    };
    registry.set(focusedBrowserPaneAtom, published);
    return () => {
      if (registry.get(focusedBrowserPaneAtom) === published) {
        registry.set(focusedBrowserPaneAtom, null);
      }
    };
  }, [
    registry,
    focused,
    surfaceId,
    paneId,
    browserSessionId,
    targetId,
    hasPage,
    canGoBack,
    canGoForward,
    canToggleDevTools,
    canFocusAddress,
    devToolsOpen,
    isEmulated,
    control,
  ]);
}

/**
 * The desktop's DevTools shortcut: docked DevTools while the active browser pane really holds focus, Isagi's own
 * otherwise. The pane claims it even when it has nothing to inspect, so a blank pane never opens Isagi's DevTools.
 */
export function routeDevToolsShortcut(
  registry: AtomRegistry.AtomRegistry,
  toggleHostDevTools: () => void,
): void {
  const pane = registry.get(focusedBrowserPaneAtom);
  if (pane && paneFocusAllowed(registry) && pane.commands.containsActiveElement()) {
    pane.commands.toggleDevTools();
    return;
  }
  toggleHostDevTools();
}
