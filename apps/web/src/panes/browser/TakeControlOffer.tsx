import { motion } from 'motion/react';
import { useEffect } from 'react';

import { browserCopy } from '../../copy/index.js';
import { uiTransition } from '../../lib/motion.js';
import {
  controlButtonClass,
  controlPrimaryClass,
  OFFER_WIDTH,
  type OfferAnchor,
} from './control-parts.js';

const SHOWN_MS = 4_000;

const copy = browserCopy.control;

/** Answers a press on a page an agent is driving. Goes away on its own. */
export function TakeControlOffer({
  at,
  onTake,
  onClose,
}: {
  readonly at: OfferAnchor;
  readonly onTake: () => void;
  /** Must keep its identity between renders, or the card never times out. */
  readonly onClose: () => void;
}) {
  useEffect(() => {
    const timer = window.setTimeout(onClose, SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [at, onClose]);
  return (
    <motion.div
      data-browser-control-offer
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={uiTransition}
      onPointerDownCapture={(event) => event.stopPropagation()}
      style={{ left: at.x - OFFER_WIDTH / 2, top: at.y + 12, width: OFFER_WIDTH }}
      className="absolute z-50 flex items-center justify-between gap-2 rounded-md border border-line/35 bg-overlay py-1.5 pr-1.5 pl-3 text-[12px] text-fg shadow-soft"
    >
      {copy.driving}
      <button
        type="button"
        onClick={onTake}
        className={`${controlButtonClass} ${controlPrimaryClass}`}
      >
        {copy.take}
      </button>
    </motion.div>
  );
}
