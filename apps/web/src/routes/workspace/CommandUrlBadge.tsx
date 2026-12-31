import type { MouseEvent, ReactNode } from 'react';

import { workbenchCopy } from '../../copy/index.js';
import type { UrlBadgeState } from '../../hooks/useUrlBadges.js';

/**
 * `compact` is the status-strip badge — port-anchored, showing `:5173 app`.
 * `url` is the drawer row, where the complete URL is the visible content.
 */
export type CommandUrlBadgePresentation = 'compact' | 'url';

/**
 * One command URL, in the two places a URL appears. A click opens it in Isagi's browser, and the
 * context menu gesture copies it. Both presentations render the same states from the same props, so
 * feedback presentation exists once (ADR 0004: it belongs at the interaction site, and a failure is
 * never swallowed). The behavior behind it belongs to the surface (`useUrlBadges`).
 *
 * **Layout stability is the load-bearing detail.** Every string a state can show
 * participates in layout from first paint and a state change toggles visibility
 * only. Without that, using a badge whose feedback is wider than its
 * label would shove its neighbours — and in the strip, shift the scroll position
 * out from under the pointer that just clicked.
 */
export function CommandUrlBadge({
  port,
  label,
  url,
  presentation,
  state,
  onOpen,
  onCopy,
}: {
  readonly port: number;
  readonly label: string;
  readonly url: string;
  readonly presentation: CommandUrlBadgePresentation;
  /** Handed down by the surface, which alone knows which badge was used last. */
  readonly state: UrlBadgeState;
  readonly onOpen: () => void;
  readonly onCopy: () => void;
}) {
  const failed = state.kind === 'copy_failed' || state.kind === 'open_failed';
  const button = {
    type: 'button',
    onClick: onOpen,
    onContextMenu: (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onCopy();
    },
    title: state.kind === 'open_failed' ? state.message : workbenchCopy.commandUrlOpenTitle(url),
    'aria-label': workbenchCopy.commandUrlOpenTitle(url),
  } as const;

  if (presentation === 'compact') {
    return (
      <button
        {...button}
        className={`grid flex-none items-center rounded-md border px-1.5 py-px font-mono text-[10px] transition-colors duration-micro ease-expo ${
          failed
            ? 'border-error/24 bg-error/10 text-error'
            : 'border-cyan/28 bg-cyan/10 text-cyan hover:border-cyan/45'
        }`}
      >
        <Stacked visible={state.kind === 'idle'}>
          <span className="text-cyan/60">:{port}</span> {label}
        </Stacked>
        <Feedback state={state} />
      </button>
    );
  }

  // The `url` presentation keeps the complete URL visible in every state, so feedback may not
  // replace it. The marker sits in a trailing slot that exists from first paint and is sized to the
  // widest marker, so nothing is appended at settlement time and a long URL's wrap point never moves.
  return (
    <button
      {...button}
      className={`-mx-1.5 inline-flex max-w-full items-baseline gap-1.5 rounded-md px-1.5 py-px text-left font-mono text-[11.5px] transition-colors duration-micro ease-expo ${
        failed ? 'text-error hover:bg-error/10' : 'text-cyan hover:bg-cyan/10'
      }`}
    >
      <span className="wrap-anywhere">{url}</span>
      <span className="grid flex-none text-[10px]">
        <Feedback state={state} prefix="· " />
      </span>
    </button>
  );
}

function Feedback({
  state,
  prefix = '',
}: {
  readonly state: UrlBadgeState;
  readonly prefix?: string;
}) {
  return (
    <>
      <Stacked visible={state.kind === 'copied'}>
        {prefix}
        {workbenchCopy.commandUrlCopied}
      </Stacked>
      <Stacked visible={state.kind === 'copy_failed'}>
        {prefix}
        {workbenchCopy.commandUrlCopyFailed}
      </Stacked>
      <Stacked visible={state.kind === 'open_failed'}>
        {prefix}
        {workbenchCopy.commandUrlOpenFailed}
      </Stacked>
    </>
  );
}

/**
 * One cell of the stack. Every sibling occupies the same grid cell, so the
 * container's size is the widest of them for its whole life and `invisible`
 * hides a string without removing it from layout.
 */
function Stacked({
  visible,
  children,
}: {
  readonly visible: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span
      className={`col-start-1 row-start-1 whitespace-nowrap ${visible ? '' : 'invisible'}`}
      aria-hidden={visible ? undefined : true}
    >
      {children}
    </span>
  );
}
