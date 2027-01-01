import { ArrowRight, Check, Copy, Hand, RotateCw, Smartphone, SquareCode } from 'lucide-react';

import type { ContextMenuItem } from '../../components/ContextMenu.js';
import { browserCopy } from '../../copy/index.js';

const copy = browserCopy.toolbar;

/** Reload actions shared by the desktop reload context menu and touch sheets. */
export function browserReloadItems(input: {
  readonly canReload: boolean;
  readonly onReload: (hard: boolean) => void;
}): readonly ContextMenuItem[] {
  return [
    {
      label: copy.reload,
      icon: RotateCw,
      disabled: !input.canReload,
      onSelect: () => input.onReload(false),
    },
    {
      label: copy.hardReload,
      icon: RotateCw,
      disabled: !input.canReload,
      onSelect: () => input.onReload(true),
    },
  ];
}

/** Secondary page actions, shared by the narrow desktop overflow menu and the phone's action sheet. */
export function browserPageItems(input: {
  readonly blank: boolean;
  readonly canReload: boolean;
  readonly canGoForward: boolean;
  /** `null` unless the user holds the page. */
  readonly onReleaseControl: (() => void) | null;
  readonly onForward: () => void;
  readonly onReload: (hard: boolean) => void;
  readonly onCopyUrl: () => void;
}): readonly ContextMenuItem[] {
  const reload = browserReloadItems({ canReload: input.canReload, onReload: input.onReload });
  return [
    ...(input.onReleaseControl
      ? [{ label: browserCopy.control.release, icon: Hand, onSelect: input.onReleaseControl }]
      : []),
    {
      label: copy.forward,
      icon: ArrowRight,
      disabled: !input.canGoForward,
      onSelect: input.onForward,
    },
    reload[1]!,
    { label: copy.copyUrl, icon: Copy, disabled: input.blank, onSelect: input.onCopyUrl },
  ];
}

/** Everything a narrow desktop toolbar has no room for. */
export function browserMoreItems(input: {
  readonly blank: boolean;
  readonly canReload: boolean;
  readonly canSetDevice: boolean;
  readonly canGoForward: boolean;
  readonly canToggleDevTools: boolean;
  readonly deviceEmulated: boolean;
  readonly devToolsOpen: boolean;
  /** `null` unless the user holds the page. */
  readonly onReleaseControl: (() => void) | null;
  readonly onForward: () => void;
  readonly onReload: (hard: boolean) => void;
  readonly onCopyUrl: () => void;
  readonly onToggleDevice: () => void;
  readonly onToggleDevTools: () => void;
}): readonly ContextMenuItem[] {
  return [
    ...browserPageItems(input),
    {
      label: copy.deviceSize,
      icon: input.deviceEmulated ? Check : Smartphone,
      disabled: !input.canSetDevice,
      onSelect: input.onToggleDevice,
    },
    {
      label: copy.devTools,
      icon: input.devToolsOpen ? Check : SquareCode,
      disabled: !input.canToggleDevTools,
      onSelect: input.onToggleDevTools,
    },
  ];
}
