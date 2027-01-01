import { motion } from 'motion/react';
import { useState } from 'react';

import { browserCopy } from '../../copy/index.js';
import { surfaceTransition } from '../../lib/motion.js';
import { controlButtonClass, controlPrimaryClass } from './control-parts.js';

const copy = browserCopy.control;

/**
 * An agent is asking for control. Floats over the top of the page, so the page never resizes under the user's hands,
 * and never takes the keyboard: whoever is typing goes on typing.
 */
export function ControlRequestCard({
  requestId,
  onRespond,
}: {
  readonly requestId: string;
  /** Settles `false` when the answer did not reach the runtime, so it can be given again. */
  readonly onRespond: (decision: 'allow' | 'deny') => Promise<boolean>;
}) {
  const [answering, setAnswering] = useState(false);
  const answer = (decision: 'allow' | 'deny') => {
    setAnswering(true);
    // An answer that arrived ends the request, and the card with it.
    void onRespond(decision).then((sent) => {
      if (!sent) setAnswering(false);
    });
  };
  return (
    <motion.div
      role="region"
      aria-live="polite"
      aria-label={copy.requestLabel}
      data-browser-control-request={requestId}
      initial={{ opacity: 0, y: -8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -5 }}
      transition={surfaceTransition}
      onPointerDownCapture={(event) => event.stopPropagation()}
      className="absolute inset-x-3 top-3 z-50 mx-auto flex w-fit flex-wrap items-center gap-x-5 gap-y-2 rounded-md border border-waiting/40 bg-overlay py-2 pr-2 pl-3.5 shadow-lift"
    >
      <span className="flex items-center gap-2.5 text-[12.5px] whitespace-nowrap text-fg">
        <span
          aria-hidden
          className="size-1.75 animate-glow rounded-full bg-waiting motion-reduce:animate-none"
        />
        {copy.request}
      </span>
      <span className="flex items-center gap-1.5">
        <button
          type="button"
          data-browser-control-deny
          disabled={answering}
          onClick={() => answer('deny')}
          className={`${controlButtonClass} border-line/40 text-fg-muted enabled:hover:border-line/60 enabled:hover:text-fg`}
        >
          {copy.keep}
        </button>
        <button
          type="button"
          data-browser-control-allow
          disabled={answering}
          onClick={() => answer('allow')}
          className={`${controlButtonClass} ${controlPrimaryClass}`}
        >
          {copy.allow}
        </button>
      </span>
    </motion.div>
  );
}
