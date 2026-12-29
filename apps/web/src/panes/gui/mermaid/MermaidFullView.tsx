import { useAtomValue } from '@effect/atom-react';
import { Network, X } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

import { mermaidDiagramCopy } from '../../../copy/chat.js';
import { surfaceTransition } from '../../../lib/motion.js';
import { isPaletteOpen, paletteAtom } from '../../../lib/palette/store.js';
import { useRegistry } from '../../../lib/state/registry.js';
import { setDiagramFullViewOpen } from '../../../lib/workspace/store.js';
import { resolveFullViewKeyAction } from './view.js';

const FOCUSABLE = 'button:not(:disabled), [tabindex="0"]';

/**
 * Full-window modal for exploring a Mermaid diagram. Registers itself in `diagramFullViewOpenAtom`
 * so `paneFocusAllowed` blocks hidden panels (plan reader, chat interrupts, focus scheduler) while
 * open. Sits below the command palette (`z-45` vs `z-50`), yields Escape/Tab when the palette opens
 * above it, and restores focus to the diagram viewport when the palette closes.
 */
export function MermaidFullView({
  onClose,
  children,
}: {
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const registry = useRegistry();
  const paletteOpen = useAtomValue(paletteAtom).open;
  const reduced = useReducedMotion() ?? false;
  const dialogRef = useRef<HTMLDivElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;

  useLayoutEffect(() => {
    setDiagramFullViewOpen(registry, true);
    return () => {
      setDiagramFullViewOpen(registry, false);
    };
  }, [registry]);

  // Land focus in the viewport on open, and again if the command palette opened above us and closed.
  const wasPaletteOpen = useRef(paletteOpen);
  useEffect(() => {
    const el = dialogRef.current;
    const focusViewport = () =>
      el?.querySelector<HTMLElement>('[role="group"]')?.focus({ preventScroll: true });
    if (!paletteOpen && wasPaletteOpen.current) {
      focusViewport();
    }
    wasPaletteOpen.current = paletteOpen;
  }, [paletteOpen]);

  useEffect(() => {
    const el = dialogRef.current;
    if (el === null) return;
    if (!isPaletteOpen(registry)) {
      el.querySelector<HTMLElement>('[role="group"]')?.focus({ preventScroll: true });
    }

    const onKey = (event: KeyboardEvent) => {
      const action = resolveFullViewKeyAction(event.key, {
        paletteOpen: isPaletteOpen(registry),
      });
      if (action === 'close') {
        event.preventDefault();
        event.stopPropagation();
        latestClose.current();
      } else if (action === 'trap-tab') {
        const focusable = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)];
        const first = focusable[0];
        const last = focusable.at(-1);
        if (first === undefined || last === undefined) return;
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !el.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !el.contains(active))) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [registry]);

  if (typeof document === 'undefined') return null;

  const hidden = reduced ? { opacity: 0 } : { opacity: 0, scale: 0.975 };

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={surfaceTransition}
      className="mermaid-full-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <motion.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${mermaidDiagramCopy.title}, ${mermaidDiagramCopy.fullView}`}
        initial={hidden}
        animate={{ opacity: 1, scale: 1 }}
        exit={hidden}
        transition={surfaceTransition}
        className="mermaid-full-dialog"
      >
        <div className="mermaid-full-head">
          <span className="mermaid-full-tile" aria-hidden="true">
            <Network size={15} strokeWidth={1.9} />
          </span>
          <h2 className="mermaid-full-title">{mermaidDiagramCopy.title}</h2>
          <span className="mermaid-full-chip">{mermaidDiagramCopy.badge}</span>
          <button
            type="button"
            className="mermaid-icon-btn mermaid-full-close"
            aria-label={mermaidDiagramCopy.closeFullView}
            title={mermaidDiagramCopy.closeFullView}
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        {children}
      </motion.div>
    </motion.div>,
    document.body,
  );
}
