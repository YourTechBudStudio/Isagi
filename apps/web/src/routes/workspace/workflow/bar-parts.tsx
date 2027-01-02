import { motion } from 'motion/react';
import { useEffect, useRef } from 'react';

import { workflowCopy, workflowErrorStageHeadline } from '../../../copy/index.js';
import { surfaceTransition } from '../../../lib/motion.js';
import type { WorkflowRunFailure } from '../../../lib/workspace/workflow/derive.js';
import type { RuntimeConnectionPhase } from '../../../lib/workspace/workflow/live.js';
import type { WorkflowLogLine } from '../../../lib/workspace/workflow/log.js';
import type { WorkflowLogView } from '../../../lib/workspace/workflow/queries.js';

/**
 * Why the run failed: the workflow's own reason, or the stage that threw.
 *
 * Both kinds share the red headline; this line is what tells them apart, and the runtime's
 * controls (not this line) decide whether a Retry is on offer.
 */
export function WorkflowFailureLine({ failure }: { readonly failure: WorkflowRunFailure | null }) {
  if (failure === null) return null;
  if (failure.kind === 'outcome') {
    return <p className="mt-0.5 text-[12.5px] leading-snug text-fg-muted">{failure.reason}</p>;
  }
  const error = failure.error;
  const where = [error.graphKey, error.nodeId].filter(Boolean).join('/');
  return (
    <>
      <p className="mt-0.5 text-[12.5px] leading-snug text-fg-muted">
        {workflowErrorStageHeadline(error.stage)}
      </p>
      {/* The runtime's own text and stable stage: diagnostic facts to quote in a bug report, framed
          as such and never voiced as product copy. The phone shows it whole: it has no tooltip. */}
      <p
        className="mt-0.5 min-w-0 truncate font-mono phone:wrap-break-word phone:whitespace-normal text-[10.5px] text-fg-subtle"
        title={`${error.stage}${where ? ` ${where}` : ''}: ${error.message}`}
      >
        {error.stage}
        {where ? ` ${where}` : ''} · {error.message}
      </p>
    </>
  );
}

export function WorkflowLogPanel({
  log,
  connection,
}: {
  readonly log: WorkflowLogView;
  readonly connection: RuntimeConnectionPhase;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, [log.lines.length]);

  return (
    <motion.div
      initial={{ height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={surfaceTransition}
      className="overflow-hidden border-t border-line/12"
    >
      <div ref={scrollRef} className="max-h-56 overflow-y-auto px-3.5 py-2">
        {log.error !== null && log.error !== undefined ? (
          // A read that failed is not an empty history. Saying "nothing recorded yet" here would be
          // the panel inventing a fact about the run out of its own inability to read one.
          <p
            role="status"
            className="flex items-center gap-2 py-2 font-mono text-[11px] text-error"
          >
            {workflowCopy.logReadFailed}
            <button
              type="button"
              onClick={log.retry}
              className="rounded-md px-1.5 py-0.5 text-blue transition duration-micro ease-expo hover:bg-blue/12"
            >
              {workflowCopy.logRetry}
            </button>
          </p>
        ) : log.lines.length === 0 ? (
          <p className="py-2 font-mono text-[11px] text-fg-subtle opacity-70">
            {log.isLoading || connection === 'connecting'
              ? workflowCopy.logConnecting
              : connection === 'disconnected'
                ? workflowCopy.logDisconnected
                : workflowCopy.logEmpty}
          </p>
        ) : (
          <div className="space-y-1">
            {log.lines.map((line) => (
              <WorkflowLogLineView key={line.eventId} line={line} />
            ))}
          </div>
        )}
      </div>
    </motion.div>
  );
}

const logToneClass: Record<WorkflowLogLine['tone'], string> = {
  debug: 'text-fg-subtle',
  info: 'text-blue',
  warning: 'text-amber',
  error: 'text-error',
};

function WorkflowLogLineView({ line }: { readonly line: WorkflowLogLine }) {
  return (
    <p className="grid grid-cols-[4.25rem_4.5rem_1fr] gap-2 font-mono text-[10.5px] leading-relaxed">
      <span className="text-fg-subtle">{formatLogTime(line.at)}</span>
      <span className={logToneClass[line.tone]}>{line.label}</span>
      <span className="min-w-0 wrap-break-word text-fg-muted">{line.body}</span>
    </p>
  );
}

function formatLogTime(ts: string) {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
