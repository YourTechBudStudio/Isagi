import { useEffect, useRef, useState } from 'react';

import { revalidationSignalAtom } from '../../state/policy.js';
import { useRegistry } from '../../state/registry.js';
import type { TerminalAttachmentSnapshot, TerminalPresentationController } from './controller.js';
import { terminalFactsAtom } from './facts.js';
import { lostIncarnation, type RejoinRun } from './rejoin.js';
import { startRejoiner, type RejoinerInput } from './rejoiner.js';

/** What the pane's attach lifecycle lends a rejoin; read again whenever a rejoin starts. */
export type RejoinAttach = Pick<RejoinerInput, 'owns' | 'attach'>;

/**
 * Sends a terminal that lost only its connection back to the same process by itself, and says whether
 * it is on its way. State-based, not event-based: a cached terminal whose socket died while its pane
 * was elsewhere rejoins when the pane shows it again.
 */
export function useTerminalRejoin(input: {
  readonly connect: boolean;
  readonly resource: TerminalPresentationController | null;
  readonly snapshot: TerminalAttachmentSnapshot;
  readonly processIncarnation: string | null;
  readonly requestKey: string;
  readonly beginAttach: () => RejoinAttach;
  readonly claim: (incarnation: string) => Promise<string>;
  readonly onRefused: RejoinerInput['onRefused'];
}): boolean {
  const registry = useRegistry();
  const { resource, requestKey } = input;
  const runRef = useRef<RejoinRun | null>(null);
  const target = input.connect
    ? lostIncarnation(input.snapshot, input.processIncarnation, runRef.current)
    : null;
  const [over, setOver] = useState<TerminalPresentationController | null>(null);
  const callbacksRef = useRef(input);
  callbacksRef.current = input;

  useEffect(() => {
    if (target === null) return;
    const rejoiner = startRejoiner({
      incarnation: target,
      previous: runRef.current,
      ...callbacksRef.current.beginAttach(),
      claim: () => callbacksRef.current.claim(target),
      onRefused: (error) => callbacksRef.current.onRefused(error),
      onTrying: (trying) => setOver(trying ? null : resource),
    });
    const wake = () => {
      rejoiner.wake();
      runRef.current = rejoiner.run();
    };
    runRef.current = rejoiner.run();
    const unsubscribeReturn = registry.subscribe(revalidationSignalAtom, wake);
    const unsubscribeFacts = registry.get(terminalFactsAtom).subscribe((fact) => {
      if (fact.type === 'runtime_connected') wake();
    });
    return () => {
      runRef.current = rejoiner.run();
      rejoiner.stop();
      unsubscribeReturn();
      unsubscribeFacts();
    };
  }, [target, resource, requestKey, registry]);

  // A rejoined terminal on screen ends the run; if it drops again at once the run continues.
  const rejoined = input.snapshot.readiness.phase === 'revealed' && target === null;
  useEffect(() => {
    if (rejoined && runRef.current) runRef.current.rejoinedAt ??= Date.now();
  }, [rejoined, resource]);

  return target !== null && (over === null || over !== resource);
}
