import { useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

/**
 * Keeps the transcript smoothly pinned to the bottom while new content arrives or cascades in,
 * unless the user scrolls up. Snaps immediately on initial mount and under reduced motion.
 *
 * `trackViewport` also keeps it pinned while the scroller itself is resized, for a list whose height
 * the user drags. Read on mount.
 */
export function useStickToBottom(revision: number, outboxLength: number, trackViewport = false) {
  const reducedMotion = useReducedMotion() ?? false;
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const scrollNodeRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);
  const lastAppliedScrollTopRef = useRef<number>(0);
  const pinned = useRef(true);

  const stopSmoothScroll = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const snapToBottom = useCallback(() => {
    stopSmoothScroll();
    const node = scrollNodeRef.current;
    if (!node || !pinned.current) return;
    node.scrollTop = node.scrollHeight;
    lastAppliedScrollTopRef.current = node.scrollTop;
  }, [stopSmoothScroll]);

  const smoothScrollToBottom = useCallback(() => {
    const node = scrollNodeRef.current;
    if (!node || !pinned.current) return;
    if (reducedMotionRef.current) {
      snapToBottom();
      return;
    }
    if (rafRef.current !== null) return;
    lastFrameTimeRef.current = performance.now();
    const tick = (now: number) => {
      rafRef.current = null;
      const current = scrollNodeRef.current;
      if (!current || !pinned.current) return;
      const target = Math.max(0, current.scrollHeight - current.clientHeight);
      const remaining = target - current.scrollTop;
      if (remaining <= 0.5) {
        current.scrollTop = target;
        lastAppliedScrollTopRef.current = current.scrollTop;
        return;
      }
      const dt = Math.min(48, Math.max(1, now - lastFrameTimeRef.current));
      lastFrameTimeRef.current = now;
      const step = remaining * (1 - Math.exp(-dt / 120));
      current.scrollTop = Math.min(target, current.scrollTop + Math.max(0.5, step));
      lastAppliedScrollTopRef.current = current.scrollTop;
      rafRef.current = window.requestAnimationFrame(tick);
    };
    rafRef.current = window.requestAnimationFrame(tick);
  }, [snapToBottom]);

  const onScroll = useCallback(() => {
    const node = scrollNodeRef.current;
    if (!node) return;
    const gap = node.scrollHeight - node.scrollTop - node.clientHeight;
    if (gap < 40) {
      pinned.current = true;
    } else if (node.scrollTop < lastAppliedScrollTopRef.current - 2) {
      pinned.current = false;
      stopSmoothScroll();
    }
  }, [stopSmoothScroll]);

  const scroll = useCallback(
    (node: HTMLDivElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      stopSmoothScroll();
      scrollNodeRef.current = node;
      if (node === null) return;
      if (pinned.current) {
        node.scrollTop = node.scrollHeight;
        lastAppliedScrollTopRef.current = node.scrollTop;
      }
      const content = node.firstElementChild;
      if (content && typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver((entries) => {
          if (!pinned.current) return;
          if (entries.some((entry) => entry.target === node)) snapToBottom();
          else smoothScrollToBottom();
        });
        observer.observe(content);
        if (trackViewport) observer.observe(node);
        observerRef.current = observer;
      }
    },
    [smoothScrollToBottom, snapToBottom, stopSmoothScroll, trackViewport],
  );

  useLayoutEffect(() => {
    if (pinned.current) smoothScrollToBottom();
  }, [revision, outboxLength, smoothScrollToBottom]);

  useEffect(
    () => () => {
      stopSmoothScroll();
      observerRef.current?.disconnect();
      observerRef.current = null;
    },
    [stopSmoothScroll],
  );

  return { scroll, onScroll };
}
