/**
 * Buffered, line-by-line cascading left-to-right reveal for streaming Markdown replies.
 *
 * Instead of animating whole Markdown blocks once on mount (leaving newly streamed lines in the
 * same paragraph or list to pop in raw), this module measures rendered visual lines in `.md` and
 * drives a multi-layer CSS mask that sweeps each line left-to-right on Isagi's `EASE_EXPO` curve.
 * While streaming, it holds a 5-line buffer ahead so lines never wrap mid-animation or stutter with
 * irregular token bursts, with a stall fallback for short/slow replies and a lag cap so large code
 * dumps never fall far behind.
 */
import { EASE_EXPO } from '../../lib/motion.js';

/** Minimum unstarted visual lines buffered ahead while streaming before starting the next line. */
export const MIN_BUFFER_LINES = 5;
/** Duration of one line's left-to-right feathered sweep (ms). */
export const LINE_REVEAL_MS = 1150;
/** Default stagger between consecutive lines starting their sweep (ms) (~8 lines overlapping across a full sweep). */
export const BASE_STAGGER_MS = 140;
/** Tightest stagger when a deep backlog (>= 24 lines) builds up during fast streams (ms). */
export const MIN_STAGGER_MS = 85;
/** How long a paused stream with fewer than `MIN_BUFFER_LINES` waits before releasing the next line (ms). */
export const STALL_FLUSH_MS = 550;
/** Maximum unstarted lines allowed to queue while streaming before excess lines collapse into one sweep. */
export const MAX_LAG_LINES = 16;
/** Maximum unstarted lines left to cascade individually once finalized; any excess collapses into one sweep. */
export const MAX_FINAL_CASCADE_LINES = 8;

/**
 * Static feathered sweep gradient (`230%` wide mask: `43.5%` solid = 100% container width,
 * `43.5%..56.5%` = 30% container-width soft feather, `56.5%..100%` = 100% container-width
 * transparent). Keeping the gradient constant avoids per-frame gradient re-rasterization so only
 * `mask-position` moves on the GPU-promoted layer.
 */
const SWEEP_GRADIENT =
  'linear-gradient(90deg, #000 0%, #000 43.5%, transparent 56.5%, transparent 100%)';
const SWEEP_MASK_WIDTH = '230%';

const BACKLOG_SPEEDUP_START = 8;
const BACKLOG_SPEEDUP_MAX = 24;

const [EXPO_X1, EXPO_Y1, EXPO_X2, EXPO_Y2] = EASE_EXPO;
const BEZIER_AX = 3 * EXPO_X1 - 3 * EXPO_X2 + 1;
const BEZIER_BX = 3 * EXPO_X2 - 6 * EXPO_X1;
const BEZIER_CX = 3 * EXPO_X1;
const BEZIER_AY = 3 * EXPO_Y1 - 3 * EXPO_Y2 + 1;
const BEZIER_BY = 3 * EXPO_Y2 - 6 * EXPO_Y1;
const BEZIER_CY = 3 * EXPO_Y1;

export interface LineBand {
  readonly top: number;
  readonly bottom: number;
}

export interface BlockMeasurementEntry {
  readonly source: string;
  readonly offsetTop: number;
  readonly offsetHeight: number;
  readonly rects: readonly LineBand[];
}

export interface BlockMeasurementCache {
  width: number;
  height: number;
  entries: BlockMeasurementEntry[];
}

export interface MeasurableBlock {
  readonly source: string;
  readonly offsetTop: number;
  readonly offsetHeight: number;
  readonly measure: () => readonly LineBand[];
}

/**
 * Resolves raw line rects across memoized `.md-block` children using `cache`.
 *
 * Reuses a block's cached rects only while the container width and that block's `source`,
 * `offsetTop`, and `offsetHeight` all still match. Once any block misses (source change, font
 * swap, or height shift), it and every subsequent block are re-measured so later offsets never
 * go stale.
 */
export function resolveCachedBlockRects(
  blocks: readonly MeasurableBlock[],
  containerSize: { readonly width: number; readonly height: number },
  cache: BlockMeasurementCache,
): readonly LineBand[] {
  if (cache.width !== containerSize.width) {
    cache.width = containerSize.width;
    cache.entries = [];
  }
  cache.height = containerSize.height;
  if (cache.entries.length > blocks.length) cache.entries.length = blocks.length;

  const allRaw: LineBand[] = [];
  let invalidated = false;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const cached = invalidated ? undefined : cache.entries[i];
    let rects: readonly LineBand[];
    if (
      cached !== undefined &&
      cached.source === block.source &&
      cached.offsetTop === block.offsetTop &&
      cached.offsetHeight === block.offsetHeight
    ) {
      rects = cached.rects;
    } else {
      invalidated = true;
      rects = block.measure();
      cache.entries[i] = {
        source: block.source,
        offsetTop: block.offsetTop,
        offsetHeight: block.offsetHeight,
        rects,
      };
    }
    for (let j = 0; j < rects.length; j += 1) allRaw.push(rects[j]!);
  }
  return allRaw;
}

export interface RevealState {
  /** Start timestamp (ms) for each line that has begun sweeping in. */
  readonly lineStarts: readonly number[];
  /** Timestamp (ms) when streamed text last grew. */
  readonly lastGrowthAt: number;
}

export interface RevealFrame {
  /** True when every measured line has finished sweeping in. */
  readonly done: boolean;
  /** True while buffering before line 0 has started. */
  readonly hidden: boolean;
  /** Bottom pixel offset of the last started line (used to clip unstarted buffered lines). */
  readonly revealedHeight: number;
  readonly maskImage: string;
  readonly maskPosition: string;
  readonly maskSize: string;
}

/**
 * Exact cubic-bezier evaluator derived from `EASE_EXPO` in `lib/motion.ts`: fast start, soft
 * landing, zero overshoot.
 */
export function easeExpoOut(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let u = t;
  for (let i = 0; i < 6; i += 1) {
    const x = ((BEZIER_AX * u + BEZIER_BX) * u + BEZIER_CX) * u - t;
    const dx = (3 * BEZIER_AX * u + 2 * BEZIER_BX) * u + BEZIER_CX;
    if (Math.abs(dx) < 1e-6) break;
    u = Math.max(0, Math.min(1, u - x / dx));
  }
  return ((BEZIER_AY * u + BEZIER_BY) * u + BEZIER_CY) * u;
}

/**
 * Merges raw container-relative vertical rects into contiguous, gap-free visual line bands covering
 * `[0, containerHeight]` so inline spans, descenders, and code backgrounds never clip at seams.
 */
export function mergeLineBands(
  rawRects: readonly LineBand[],
  containerHeight: number,
): readonly LineBand[] {
  if (rawRects.length === 0 || containerHeight <= 0) return [];
  const sorted = rawRects
    .filter((rect) => rect.bottom > rect.top)
    .sort((a, b) => a.top - b.top || a.bottom - b.bottom);
  if (sorted.length === 0) return [];

  const merged: { top: number; bottom: number }[] = [];
  for (const rect of sorted) {
    const prev = merged[merged.length - 1];
    const mid = (rect.top + rect.bottom) / 2;
    if (prev !== undefined && (rect.top < prev.bottom - 2 || mid <= prev.bottom)) {
      prev.top = Math.min(prev.top, rect.top);
      prev.bottom = Math.max(prev.bottom, rect.bottom);
    } else {
      merged.push({ top: rect.top, bottom: rect.bottom });
    }
  }

  const totalHeight = Math.ceil(containerHeight);
  return merged.map((band, index) => {
    const prev = index > 0 ? merged[index - 1]! : null;
    const next = index < merged.length - 1 ? merged[index + 1]! : null;
    const top = prev === null ? 0 : Math.floor((prev.bottom + band.top) / 2);
    const bottom = next === null ? totalHeight : Math.floor((band.bottom + next.top) / 2);
    return { top: Math.max(0, top), bottom: Math.max(top + 1, Math.min(totalHeight, bottom)) };
  });
}

/**
 * Measures raw container-relative vertical rects inside a single `.md-block` element. Earlier
 * memoized blocks can cache their result at a given container width so streaming deltas only walk
 * the actively growing last block.
 */
export function measureBlockRawRects(
  blockEl: HTMLElement,
  containerTop: number,
): readonly LineBand[] {
  if (typeof document === 'undefined' || typeof document.createRange !== 'function') return [];
  const raw: LineBand[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node !== null) {
    if (node.nodeValue !== null && node.nodeValue.trim().length > 0) {
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      for (let i = 0; i < rects.length; i += 1) {
        const rect = rects[i]!;
        if (rect.width <= 0 || rect.height <= 0) continue;
        raw.push({
          top: rect.top - containerTop,
          bottom: rect.bottom - containerTop,
        });
      }
    }
    node = walker.nextNode();
  }

  // Include non-text horizontal elements (code block headers and horizontal rules) as their own bands.
  for (const element of blockEl.querySelectorAll('.code-head, hr')) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    raw.push({
      top: rect.top - containerTop,
      bottom: rect.bottom - containerTop,
    });
  }

  return raw;
}

/** Stagger interval between consecutive line starts, gently tightening only for deep backlogs. */
export function staggerForBacklog(bufferedAhead: number): number {
  if (bufferedAhead <= BACKLOG_SPEEDUP_START) return BASE_STAGGER_MS;
  if (bufferedAhead >= BACKLOG_SPEEDUP_MAX) return MIN_STAGGER_MS;
  const ratio =
    (bufferedAhead - BACKLOG_SPEEDUP_START) / (BACKLOG_SPEEDUP_MAX - BACKLOG_SPEEDUP_START);
  return Math.round(BASE_STAGGER_MS - ratio * (BASE_STAGGER_MS - MIN_STAGGER_MS));
}

export function initialRevealState(now: number): RevealState {
  return { lineStarts: [], lastGrowthAt: now };
}

/**
 * Advances which lines have started their sweep at timestamp `now`.
 *
 * While `streaming` is true, holds back until at least `MIN_BUFFER_LINES` unstarted lines sit in
 * the buffer (or `STALL_FLUSH_MS` has elapsed since the last text growth). Excess lines past
 * `MAX_LAG_LINES` (or `MAX_FINAL_CASCADE_LINES` once finalized) collapse onto the same `now`
 * timestamp so large replies sweep in smoothly without falling far behind.
 */
export function advanceReveal(
  state: RevealState,
  input: {
    readonly totalLines: number;
    readonly streaming: boolean;
    readonly now: number;
  },
): RevealState {
  const { totalLines, streaming, now } = input;
  const trimmed =
    state.lineStarts.length > totalLines ? state.lineStarts.slice(0, totalLines) : state.lineStarts;
  const bufferedAhead = totalLines - trimmed.length;
  if (bufferedAhead === 0) {
    return trimmed === state.lineStarts ? state : { ...state, lineStarts: trimmed };
  }

  const stallReady = now - state.lastGrowthAt >= STALL_FLUSH_MS;
  if (streaming && bufferedAhead < MIN_BUFFER_LINES && !stallReady) {
    return trimmed === state.lineStarts ? state : { ...state, lineStarts: trimmed };
  }

  const lagCap = streaming ? MAX_LAG_LINES : MAX_FINAL_CASCADE_LINES;
  const excess = bufferedAhead > lagCap ? bufferedAhead - lagCap : 0;

  if (trimmed.length > 0 && excess === 0) {
    const earliestStart = trimmed[trimmed.length - 1]! + staggerForBacklog(bufferedAhead);
    if (now < earliestStart) {
      return trimmed === state.lineStarts ? state : { ...state, lineStarts: trimmed };
    }
  }

  // Always stamp newly released lines at `now` (never a past `prevStart + stagger`) so lines
  // released after a buffer hold or pause always play their full feathered sweep from 0%.
  const releaseCount = excess > 0 ? excess : 1;
  const added = new Array<number>(releaseCount).fill(now);
  return { ...state, lineStarts: [...trimmed, ...added] };
}

/**
 * Computes when the reveal loop next needs to run: `0` for the next animation frame while any line
 * is actively sweeping, a positive millisecond delay while waiting for a stagger or stall flush,
 * or `null` when idle and waiting for more streamed text.
 */
export function nextRevealWakeMs(
  state: RevealState,
  input: {
    readonly totalLines: number;
    readonly streaming: boolean;
    readonly now: number;
  },
): number | null {
  const { totalLines, streaming, now } = input;
  const started = Math.min(state.lineStarts.length, totalLines);
  for (let i = started - 1; i >= 0; i -= 1) {
    if (now - state.lineStarts[i]! < LINE_REVEAL_MS) return 0;
  }

  const bufferedAhead = totalLines - started;
  if (bufferedAhead <= 0) return null;

  if (streaming && bufferedAhead < MIN_BUFFER_LINES) {
    return Math.max(0, state.lastGrowthAt + STALL_FLUSH_MS - now);
  }
  if (started === 0) return 0;
  return Math.max(0, state.lineStarts[started - 1]! + staggerForBacklog(bufferedAhead) - now);
}

/**
 * Computes the multi-layer CSS mask for the current animation frame: one solid rect covering all
 * already-finished lines plus one feathered horizontal gradient per active sweep group (consecutive
 * lines sharing a start timestamp merge into one band so collapsed tails stay O(1) mask layers).
 */
export function buildRevealFrame(
  lines: readonly LineBand[],
  lineStarts: readonly number[],
  now: number,
): RevealFrame {
  const started = Math.min(lineStarts.length, lines.length);
  if (started === 0) {
    return {
      done: lines.length === 0,
      hidden: true,
      revealedHeight: 0,
      maskImage: '',
      maskPosition: '',
      maskSize: '',
    };
  }

  let fullyRevealed = 0;
  while (fullyRevealed < started && now - lineStarts[fullyRevealed]! >= LINE_REVEAL_MS) {
    fullyRevealed += 1;
  }

  if (fullyRevealed >= lines.length) {
    return {
      done: true,
      hidden: false,
      revealedHeight: lines[lines.length - 1]!.bottom,
      maskImage: '',
      maskPosition: '',
      maskSize: '',
    };
  }

  const images: string[] = [];
  const positions: string[] = [];
  const sizes: string[] = [];

  if (fullyRevealed > 0) {
    const revealedBottom = lines[fullyRevealed - 1]!.bottom;
    images.push('linear-gradient(#000, #000)');
    positions.push('0px 0px');
    sizes.push(`100% ${revealedBottom}px`);
  }

  let i = fullyRevealed;
  while (i < started) {
    const startTime = lineStarts[i]!;
    const bandTop = lines[i]!.top;
    let bandBottom = lines[i]!.bottom;
    while (i + 1 < started && lineStarts[i + 1] === startTime) {
      i += 1;
      bandBottom = lines[i]!.bottom;
    }
    const t = Math.max(0, Math.min(1, (now - startTime) / LINE_REVEAL_MS));
    const eased = easeExpoOut(t);
    const xPct = ((1 - eased) * 100).toFixed(2);
    images.push(SWEEP_GRADIENT);
    positions.push(`${xPct}% ${bandTop}px`);
    sizes.push(`${SWEEP_MASK_WIDTH} ${Math.max(1, bandBottom - bandTop)}px`);
    i += 1;
  }

  return {
    done: false,
    hidden: false,
    revealedHeight: lines[started - 1]!.bottom,
    maskImage: images.join(', '),
    maskPosition: positions.join(', '),
    maskSize: sizes.join(', '),
  };
}
