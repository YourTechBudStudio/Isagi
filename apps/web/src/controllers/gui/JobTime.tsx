import type { JobStretchWire } from '@isagi/shared/contracts';

import { activityCopy } from '../../copy/index.js';
import { jobElapsed, jobTimeText } from '../../lib/chat/activity.js';
import { useNow } from '../../lib/chat/useNow.js';

/**
 * How long a background job has worked, ticking while it does. Nothing when no time is known; a time
 * with an unrecorded part says it is only a minimum. It ticks alone, so a long chat's rows do not
 * re-render each second.
 */
export function JobTime({ stretches }: { readonly stretches: readonly JobStretchWire[] }) {
  const now = useNow(stretches.at(-1)?.state === 'running');
  const elapsed = jobElapsed(stretches, now);
  if (elapsed === null) return null;
  return (
    <span
      className="job-time"
      title={elapsed.atLeast ? activityCopy.time.atLeastTitle : activityCopy.time.title}
    >
      {jobTimeText(elapsed)}
    </span>
  );
}
