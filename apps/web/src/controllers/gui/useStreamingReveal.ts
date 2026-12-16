import { useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  advanceReveal,
  buildRevealFrame,
  initialRevealState,
  measureBlockRawRects,
  mergeLineBands,
  nextRevealWakeMs,
  resolveCachedBlockRects,
  type BlockMeasurementCache,
  type LineBand,
  type MeasurableBlock,
  type RevealState,
} from './streaming-reveal.js';

interface AppliedRevealStyles {
  promoted: boolean;
  hidden: boolean;
  maxHeight: string;
  maskImage: string;
  maskSize: string;
  maskPosition: string;
}

const emptyApplied = (): AppliedRevealStyles => ({
  promoted: false,
  hidden: false,
  maxHeight: '',
  maskImage: '',
  maskSize: '',
  maskPosition: '',
});

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function clearRevealStyles(clipEl: HTMLElement | null, mdEl: HTMLElement | null) {
  if (clipEl !== null) {
    clipEl.style.maxHeight = '';
    clipEl.style.overflow = '';
    clipEl.style.contain = '';
  }
  if (mdEl !== null) {
    mdEl.style.visibility = '';
    mdEl.style.transform = '';
    mdEl.style.willChange = '';
    mdEl.style.contain = '';
    mdEl.style.maskImage = '';
    mdEl.style.maskPosition = '';
    mdEl.style.maskSize = '';
    mdEl.style.maskRepeat = '';
    mdEl.style.maskComposite = '';
  }
}

/**
 * Incrementally measures visual lines across `.md`'s memoized `.md-block` children. Completed
 * blocks reuse their cached container-relative rects only while container width and each block's
 * source, `offsetTop`, and `offsetHeight` remain unchanged.
 */
function measureCachedVisualLines(
  mdEl: HTMLElement,
  blocks: readonly string[],
  cache: BlockMeasurementCache,
): readonly LineBand[] {
  const containerRect = mdEl.getBoundingClientRect();
  if (containerRect.height <= 0) return [];

  const children = mdEl.children;
  const count = Math.min(children.length, blocks.length);
  const measurable: MeasurableBlock[] = [];
  for (let i = 0; i < count; i += 1) {
    const child = children[i] as HTMLElement;
    const childRect = child.getBoundingClientRect();
    measurable.push({
      source: blocks[i]!,
      offsetTop: Math.round(childRect.top - containerRect.top),
      offsetHeight: Math.round(childRect.height),
      measure: () => measureBlockRawRects(child, containerRect.top),
    });
  }

  const allRaw = resolveCachedBlockRects(
    measurable,
    { width: mdEl.clientWidth, height: mdEl.clientHeight },
    cache,
  );
  return mergeLineBands(allRaw, containerRect.height);
}

/**
 * Drives the buffered, visual-line-by-line cascading left-to-right reveal on a live streaming
 * reply. Promotes only the actively revealing `.md` onto its own GPU compositor layer with a
 * static feathered gradient and diffed `mask-position` updates, pauses its scheduler when idle,
 * and releases the layer as soon as the reply settles. Restored history replies and reduced-motion
 * users bypass this completely.
 */
export function useStreamingReveal(blocks: readonly string[], streaming: boolean) {
  const reducedMotion = useReducedMotion() ?? false;
  const [revealActive, setRevealActive] = useState(() => streaming && !reducedMotion);
  const clipRef = useRef<HTMLDivElement>(null);
  const mdRef = useRef<HTMLDivElement>(null);
  const linesRef = useRef<readonly LineBand[]>([]);
  const stateRef = useRef<RevealState>(initialRevealState(nowMs()));
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const lastSignatureRef = useRef('');
  const appliedRef = useRef<AppliedRevealStyles>(emptyApplied());
  const blockCacheRef = useRef<BlockMeasurementCache>({ width: -1, height: -1, entries: [] });
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  const cancelScheduled = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const teardown = useCallback(() => {
    cancelScheduled();
    clearRevealStyles(clipRef.current, mdRef.current);
    appliedRef.current = emptyApplied();
    setRevealActive(false);
  }, [cancelScheduled]);

  const applyFrame = useCallback(
    (now: number): number | null => {
      const clipEl = clipRef.current;
      const mdEl = mdRef.current;
      if (clipEl === null || mdEl === null) return null;

      const totalLines = linesRef.current.length;
      stateRef.current = advanceReveal(stateRef.current, {
        totalLines,
        streaming: streamingRef.current,
        now,
      });
      const frame = buildRevealFrame(linesRef.current, stateRef.current.lineStarts, now);

      if (!streamingRef.current && frame.done) {
        teardown();
        return null;
      }

      const applied = appliedRef.current;
      if (!applied.promoted) {
        applied.promoted = true;
        clipEl.style.overflow = 'hidden';
        clipEl.style.contain = 'layout style';
        mdEl.style.transform = 'translateZ(0)';
        mdEl.style.willChange = 'mask-position';
        mdEl.style.contain = 'layout style';
        mdEl.style.maskRepeat = 'no-repeat';
        mdEl.style.maskComposite = 'add';
      }

      const nextMaxHeight = `${frame.revealedHeight}px`;
      if (applied.maxHeight !== nextMaxHeight) {
        applied.maxHeight = nextMaxHeight;
        clipEl.style.maxHeight = nextMaxHeight;
      }

      if (frame.hidden) {
        if (!applied.hidden) {
          applied.hidden = true;
          mdEl.style.visibility = 'hidden';
        }
      } else {
        if (applied.hidden) {
          applied.hidden = false;
          mdEl.style.visibility = '';
        }
        if (applied.maskImage !== frame.maskImage) {
          applied.maskImage = frame.maskImage;
          mdEl.style.maskImage = frame.maskImage;
        }
        if (frame.maskImage !== '') {
          if (applied.maskSize !== frame.maskSize) {
            applied.maskSize = frame.maskSize;
            mdEl.style.maskSize = frame.maskSize;
          }
          if (applied.maskPosition !== frame.maskPosition) {
            applied.maskPosition = frame.maskPosition;
            mdEl.style.maskPosition = frame.maskPosition;
          }
        }
      }

      return nextRevealWakeMs(stateRef.current, {
        totalLines,
        streaming: streamingRef.current,
        now,
      });
    },
    [teardown],
  );

  const scheduleNext = useCallback(
    (delayMs: number | null) => {
      cancelScheduled();
      if (delayMs === null) return;
      if (delayMs === 0) {
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          scheduleNext(applyFrame(nowMs()));
        });
      } else {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          scheduleNext(applyFrame(nowMs()));
        }, delayMs);
      }
    },
    [applyFrame, cancelScheduled],
  );

  // Respect mid-session reduced-motion changes immediately.
  useEffect(() => {
    if (reducedMotion && revealActive) teardown();
  }, [reducedMotion, revealActive, teardown]);

  // Re-measure only changed blocks synchronously before paint so new buffered lines never flash.
  useLayoutEffect(() => {
    if (!revealActive || reducedMotion) {
      clearRevealStyles(clipRef.current, mdRef.current);
      return;
    }
    const mdEl = mdRef.current;
    if (mdEl === null) return;
    linesRef.current = measureCachedVisualLines(mdEl, blocks, blockCacheRef.current);
    const signature = `${blocks.length}:${blocks[blocks.length - 1]?.length ?? 0}`;
    if (signature !== lastSignatureRef.current) {
      lastSignatureRef.current = signature;
      stateRef.current = { ...stateRef.current, lastGrowthAt: nowMs() };
    }
    scheduleNext(applyFrame(nowMs()));
  }, [blocks, streaming, revealActive, reducedMotion, applyFrame, scheduleNext]);

  useEffect(() => {
    if (!revealActive || reducedMotion) return;
    const mdEl = mdRef.current;
    if (mdEl === null) return;

    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (
              mdEl.clientWidth === blockCacheRef.current.width &&
              mdEl.clientHeight === blockCacheRef.current.height
            ) {
              return;
            }
            linesRef.current = measureCachedVisualLines(
              mdEl,
              blocksRef.current,
              blockCacheRef.current,
            );
            scheduleNext(applyFrame(nowMs()));
          });
    observer?.observe(mdEl);

    return () => {
      cancelScheduled();
      observer?.disconnect();
    };
  }, [revealActive, reducedMotion, applyFrame, scheduleNext, cancelScheduled]);

  return { clipRef, mdRef };
}
