import { Link2 } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';

import type { CommandSummary } from '@isagi/shared/contracts';

import { LiveAnnouncement } from '../../components/LiveAnnouncement.js';
import { workbenchCopy } from '../../copy/index.js';
import { useUrlBadges, type UrlBadges } from '../../hooks/useUrlBadges.js';
import { uiTransition } from '../../lib/motion.js';
import {
  commandBadgeId,
  commandEndpointsPresentation,
  commandPortsSignature,
  isPathlessCommandPort,
  type CommandEndpointsSummary,
} from '../../lib/workspace/command-ports.js';
import { CommandUrlBadge } from './CommandUrlBadge.js';
import { ResolvedPortBadge } from './ResolvedPortBadge.js';

/**
 * The command drawer's endpoints affordance: a toggle in the detail header and
 * the popover it opens.
 *
 * It is closed by default and floats over the log rather than expanding above it,
 * because the status strip is the primary endpoint surface — it already carries
 * the resolved port and the label without any interaction. The drawer is where
 * the user goes to read logs, so the endpoints panel is a genuine fallback and
 * takes no space from the thing they came for.
 *
 * The toggle changes tone rather than hiding when `ports` is `null`: the strip
 * renders no badges at all then, so this popover is the *only* channel.
 *
 * Opening a URL closes the popover and the drawer, because the user asked to go
 * to the page. Copying one, or failing to open it, closes neither.
 */
export function CommandEndpoints({
  worktreeId,
  commandName,
  ports,
}: {
  readonly worktreeId: number;
  readonly commandName: string;
  readonly ports: CommandSummary['ports'];
}) {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const containerRef = useRef<HTMLSpanElement>(null);
  const panelId = useId();

  const presentation = commandEndpointsPresentation(ports);
  const signature = commandPortsSignature(ports);

  // Close, and return focus to the toggle only when focus is still inside the
  // popover. On an outside click focus is going where the user just clicked;
  // dragging it back to the toggle would be taking it from them.
  const close = useCallback(() => {
    setOpen(false);
    const container = containerRef.current;
    if (container && document.activeElement && container.contains(document.activeElement)) {
      toggleRef.current?.focus();
    }
  }, []);

  // The drawer closes with it, and the page takes the keyboard, so focus is not returned here.
  const { badges, announcement } = useUrlBadges(worktreeId, () => setOpen(false));

  // One rule for state that moves underneath an open popover: any change to the
  // command's resolved facts, or to which command is selected, dismisses it. A
  // command that stops drops to `[]` and loses its toggle entirely, so the
  // popover must never outlive its trigger; and a refetch that reports `null`
  // must not silently re-label a panel the reader is mid-way through.
  useEffect(() => {
    setOpen(false);
  }, [signature, commandName]);

  useEffect(() => {
    if (!open) {
      return;
    }
    // Escape is listened for in the capture phase and consumed, so the drawer's
    // own window-level Escape handler never sees it. Dismissal belongs to the
    // topmost open surface, and while this popover is open that is this popover.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.stopPropagation();
      close();
    };
    // A click inside the drawer but outside this popover dismisses only the
    // popover; the drawer's own handler already ignores clicks within itself.
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, close]);

  if (!presentation) {
    return null;
  }

  const { summary, ports: resolved, tone } = presentation;

  return (
    <span ref={containerRef} className="relative flex items-center">
      <button
        ref={toggleRef}
        type="button"
        onClick={() => {
          if (open) {
            close();
            return;
          }
          setOpen(true);
        }}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={open ? workbenchCopy.commandEndpointsHide : workbenchCopy.commandEndpointsShow}
        className={`flex h-6 items-center gap-1.5 rounded-md border px-1.5 font-mono text-[10px] transition-colors duration-micro ease-expo ${
          tone === 'attention'
            ? 'border-amber/32 bg-amber/10 text-amber hover:border-amber/55'
            : 'border-cyan/26 bg-cyan/10 text-cyan hover:border-cyan/48'
        }`}
      >
        <Link2 size={10} aria-hidden />
        <span className="opacity-75">{summaryLabel(summary)}</span>
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            id={panelId}
            role="group"
            aria-label={workbenchCopy.commandEndpointsLabel}
            initial={{ opacity: 0, y: -6, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.985 }}
            transition={uiTransition}
            className="absolute top-full right-0 z-20 mt-1.5 w-max min-w-84 max-w-[min(34rem,70vw)] rounded-xl border border-line/26 bg-canvas/96 p-3 shadow-soft backdrop-blur-md"
          >
            <p className="mb-2 font-mono text-[9px] tracking-widest text-fg-subtle uppercase opacity-60">
              {workbenchCopy.commandEndpointsLabel}
            </p>

            <EndpointsBody summary={summary} ports={resolved} badges={badges} />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Outside the popover on purpose: a live region that goes away with its
          trigger announces nothing. */}
      <LiveAnnouncement announcement={announcement} />
    </span>
  );
}

/** The same endpoints listed in place, for a header with no room to float a popover from. */
export function CommandEndpointsList({
  worktreeId,
  ports,
}: {
  readonly worktreeId: number;
  readonly ports: CommandSummary['ports'];
}) {
  const presentation = commandEndpointsPresentation(ports);
  const { badges, announcement } = useUrlBadges(worktreeId);
  if (!presentation) return null;
  return (
    <div
      role="group"
      aria-label={workbenchCopy.commandEndpointsLabel}
      className="flex-none border-b border-line/12 px-4 py-2 [&_button]:min-h-11 [&_button]:items-center"
    >
      <EndpointsBody summary={presentation.summary} ports={presentation.ports} badges={badges} />
      <LiveAnnouncement announcement={announcement} />
    </div>
  );
}

function EndpointsBody({
  summary,
  ports: resolved,
  badges,
}: {
  readonly summary: CommandEndpointsSummary;
  readonly ports: NonNullable<ReturnType<typeof commandEndpointsPresentation>>['ports'];
  readonly badges: UrlBadges;
}) {
  return summary.kind === 'unknown' ? (
    <p className="text-[12.5px] leading-relaxed text-fg-subtle">
      {workbenchCopy.commandPortsUnavailable}
    </p>
  ) : (
    <>
      {resolved.map((entry) => (
        <div key={entry.port} className="pt-0.5 pb-1.5">
          <div className="flex items-center gap-2">
            <ResolvedPortBadge port={entry.port} />
            {entry.envVar && (
              <span className="font-mono text-[10px] text-fg-subtle opacity-85">
                ${entry.envVar}
              </span>
            )}
            {isPathlessCommandPort(entry) && (
              <span className="font-mono text-[11px] text-fg-subtle opacity-70">
                {workbenchCopy.commandPortNoPaths}
              </span>
            )}
          </div>
          {entry.urls.length > 0 && (
            <div className="mt-0.5 ml-2 border-l border-line/22 pl-3.5">
              {entry.urls.map((url) => {
                // Labels are unique within a port; paths are not, so
                // two rows can compose the same URL. The identity that
                // keys this row is the identity its feedback shows under.
                const badgeId = commandBadgeId(entry.port, url.label);
                return (
                  <div key={badgeId} className="flex min-w-0 items-baseline gap-2">
                    <span className="w-12 flex-none font-mono text-[10.5px] text-fg-subtle">
                      {url.label}
                    </span>
                    <CommandUrlBadge
                      port={entry.port}
                      label={url.label}
                      url={url.url}
                      presentation="url"
                      state={badges.stateOf(badgeId)}
                      onOpen={() => badges.open(badgeId, url.url)}
                      onCopy={() => badges.copy(badgeId, url.url)}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ))}
    </>
  );
}

function summaryLabel(summary: CommandEndpointsSummary): string {
  switch (summary.kind) {
    case 'urls':
      return workbenchCopy.commandEndpointsUrlCount(summary.count);
    case 'ports':
      return workbenchCopy.commandEndpointsPortCount(summary.count);
    case 'unknown':
      return workbenchCopy.commandEndpointsUnknown;
  }
}
