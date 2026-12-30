import { useCallback, useEffect, useRef, useState } from 'react';

import type { ArtifactDescriptorWire, ReadGuiArtifactOutput } from '@isagi/shared/contracts';

import { loadArtifact, type ArtifactLoad } from './artifact-model.js';

/** One read of an artifact at a time, with only the latest answer kept. Nothing is read before `refresh`. */
export function useArtifactLoad(
  artifact: ArtifactDescriptorWire,
  readArtifact: (artifact: ArtifactDescriptorWire) => Promise<ReadGuiArtifactOutput>,
): { readonly load: ArtifactLoad; readonly refreshing: boolean; readonly refresh: () => void } {
  const [load, setLoad] = useState<ArtifactLoad>({ status: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const requestRef = useRef(0);
  const refresh = useCallback(() => {
    const request = ++requestRef.current;
    setRefreshing(true);
    void loadArtifact(readArtifact, artifact).then((next) => {
      if (requestRef.current !== request) return;
      setLoad(next);
      setRefreshing(false);
    });
  }, [artifact, readArtifact]);
  useEffect(
    () => () => {
      requestRef.current++;
    },
    [],
  );
  return { load, refreshing, refresh };
}
