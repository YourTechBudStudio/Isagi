import { useEffect, useState } from 'react';

import { activityCopy } from '../../copy/index.js';

const copy = activityCopy.sidebar;

/**
 * Shared stop-action and error state for spawn-backed sidebar panels.
 */
export function useSpawnStopAction(
  spawnId: string,
  running: boolean,
  stopSpawn: (spawnId: string) => Promise<void>,
) {
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    if (!running) setStopping(false);
  }, [running]);

  const clearError = () => setError(null);
  const fail = (cause: unknown) =>
    setError(copy.actionFailed(cause instanceof Error ? cause.message : String(cause)));
  const stop = () => {
    setError(null);
    setStopping(true);
    stopSpawn(spawnId).catch((cause: unknown) => {
      setStopping(false);
      fail(cause);
    });
  };

  return { error, stopping, clearError, fail, stop };
}
