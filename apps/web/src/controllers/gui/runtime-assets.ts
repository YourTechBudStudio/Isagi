import { useAtomValue } from '@effect/atom-react';
import { useCallback } from 'react';

import { runtimeUrlAtom } from '../../lib/runtime/runtime-url.js';

/**
 * Resolves the runtime's root-relative attachment URLs (`/api/v1/agent-sessions/:id/gui/…`) against
 * the runtime this page talks to, local or remote. `null` until the runtime URL is known.
 */
export function useRuntimeAssetUrl(): (path: string) => string | null {
  const runtimeUrl = useAtomValue(runtimeUrlAtom);
  const base = runtimeUrl._tag === 'Success' ? runtimeUrl.value : null;
  return useCallback(
    (path: string) => {
      if (base === null) return null;
      try {
        return new URL(path, base).toString();
      } catch {
        return null;
      }
    },
    [base],
  );
}
