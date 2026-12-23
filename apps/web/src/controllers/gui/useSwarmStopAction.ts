import { useEffect, useState } from 'react';

import { activityCopy } from '../../copy/index.js';
import type { SwarmStatus } from './swarm-model.js';

/**
 * Stop for the swarm panel. A live swarm takes a moment to go quiet after the runtime accepts the
 * request, so "Stopping…" lasts until it has; one that was already quiet has nothing to wait for.
 */
export function useSwarmStopAction(status: SwarmStatus, stopSwarm: () => Promise<void>) {
  const [phase, setPhase] = useState<'requested' | 'accepted' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = status === 'live';

  useEffect(() => {
    // Cleared rather than derived, so a swarm that later wakes does not read as stopping again.
    if (phase === 'accepted' && !live) setPhase(null);
  }, [phase, live]);

  const stop = () => {
    setError(null);
    setPhase('requested');
    stopSwarm().then(
      () => setPhase('accepted'),
      (cause: unknown) => {
        setPhase(null);
        setError(
          activityCopy.sidebar.actionFailed(cause instanceof Error ? cause.message : String(cause)),
        );
      },
    );
  };

  return { stopping: phase === 'requested' || (phase === 'accepted' && live), error, stop };
}
