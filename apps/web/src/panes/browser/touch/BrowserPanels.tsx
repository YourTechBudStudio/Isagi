import { ArrowLeft, Keyboard, RotateCw } from 'lucide-react';
import type { ReactNode } from 'react';

import {
  FloatingPanel,
  FloatingPanelButton,
  FloatingPanels,
} from '../../../components/phone/index.js';
import { browserCopy } from '../../../copy/index.js';
import { controlButtonClass, controlPrimaryClass } from '../control-parts.js';

const copy = browserCopy.toolbar;
const controlCopy = browserCopy.control;

/** The browser's controls under a thumb: Back on its own, and the address with Reload. */
export function BrowserPanels({
  canGoBack,
  blank,
  loading,
  address,
  onBack,
  onReload,
  onOpenKeyboard,
}: {
  readonly canGoBack: boolean;
  readonly blank: boolean;
  readonly loading: boolean;
  readonly address: ReactNode;
  readonly onBack: () => void;
  readonly onReload: () => void;
  /** Set while the page could take text and the keyboard is closed. */
  readonly onOpenKeyboard: (() => void) | null;
}) {
  return (
    <FloatingPanels>
      <FloatingPanel className="flex-none">
        <FloatingPanelButton label={copy.back} disabled={!canGoBack} onClick={onBack}>
          <ArrowLeft size={19} aria-hidden />
        </FloatingPanelButton>
      </FloatingPanel>
      <FloatingPanel className="relative flex min-w-0 flex-1 items-center pl-4 focus-within:outline-blue/60">
        {address}
        {onOpenKeyboard ? (
          <FloatingPanelButton label={copy.openKeyboard} onClick={onOpenKeyboard}>
            <Keyboard size={19} aria-hidden />
          </FloatingPanelButton>
        ) : null}
        <FloatingPanelButton label={copy.reload} disabled={blank} onClick={onReload}>
          <RotateCw size={17} aria-hidden />
        </FloatingPanelButton>
        {loading ? (
          // Clipped here and not by the panel, whose path suggestions reach outside it.
          <span
            aria-hidden
            className="pointer-events-none absolute inset-0 overflow-hidden rounded-[18px]"
          >
            <span data-browser-progress className="command-sweep command-sweep-pinned" />
          </span>
        ) : null}
      </FloatingPanel>
    </FloatingPanels>
  );
}

/** Stands in for the controls while an agent holds the page: none of them would work. */
export function AgentPanel({
  starting,
  onTake,
}: {
  readonly starting: boolean;
  readonly onTake: () => void;
}) {
  return (
    <FloatingPanels>
      <FloatingPanel className="flex min-w-0 flex-1 items-center gap-2.5 pr-1.5 pl-4">
        <span
          aria-hidden
          className="size-1.75 flex-none animate-breathe rounded-full bg-working motion-reduce:animate-none"
        />
        <span
          role="status"
          data-browser-control-status="agent"
          className="min-w-0 flex-1 truncate text-[13px] text-fg"
        >
          {starting ? controlCopy.agentStarting : controlCopy.agent}
        </span>
        <button
          type="button"
          data-browser-take-control
          disabled={starting}
          onClick={onTake}
          className={`${controlButtonClass} ${controlPrimaryClass}`}
        >
          {controlCopy.take}
        </button>
      </FloatingPanel>
    </FloatingPanels>
  );
}
