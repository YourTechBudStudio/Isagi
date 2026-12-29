import { useEffect, useState } from 'react';

/** Slightly longer than `--duration-dock` (440ms) so `will-change` and the exiting stage clear after arrival. */
const DECK_DOCK_SETTLE_MS = 480;

/**
 * Coordinates the one-way GPU docking glide when a live empty chat receives its first message:
 * arms `docking` on the exact render `isEmpty` flips `true → false` while the live chat stays
 * mounted, then releases `will-change` and unmounts the exiting hero once the glide settles.
 */
export function useEmptyStageMotion(isEmpty: boolean, liveChatMounted: boolean) {
  const [prevEmpty, setPrevEmpty] = useState(isEmpty);
  const [docking, setDocking] = useState(false);

  if (prevEmpty !== isEmpty) {
    setPrevEmpty(isEmpty);
    if (prevEmpty && !isEmpty && liveChatMounted) {
      setDocking(true);
    } else if (!liveChatMounted || isEmpty) {
      setDocking(false);
    }
  } else if (!liveChatMounted && docking) {
    setDocking(false);
  }

  useEffect(() => {
    if (!docking) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const timer = window.setTimeout(() => setDocking(false), reduced ? 0 : DECK_DOCK_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [docking]);

  return { docking, showEmptyStage: isEmpty || docking };
}
