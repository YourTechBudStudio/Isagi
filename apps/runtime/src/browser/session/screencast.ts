import { Clock, Duration, Effect, Fiber, Semaphore, type Scope } from 'effect';

import { browserViewportBounds } from '@isagi/shared/contracts';

import { MOTION_DETAILS, type MotionDetail, type MotionDetailLevel } from './motion-detail.js';

export const RENDER_SCALE = 2;
export const SCREENCAST_SETTLE_MS = 200;
/** Captured frames Chromium may be encoding or sending at once. It drops any beyond this. */
export const SCREENCAST_FRAMES_IN_FLIGHT = 6;
/** How long a reduced frame nobody asked for waits for a second one before its still is taken. */
export const HELD_FRAME_MS = 50;
/** A change this soon after the viewer did something is probably the answer to it. */
export const INTERACTION_MS = 1_000;
/** Frames without a settle between them before the page counts as moving rather than changing once. */
export const MOTION_AFTER_FRAMES = 4;
export const STILL_TIMEOUT_MS = 3_000;
export const CDP_CONTROL_TIMEOUT_MS = 1_500;
/** Bounds one input command, so input to a page paused in DevTools never hangs its handler. */
export const INPUT_TIMEOUT_MS = 3_000;
/** Scrolls and pointer moves the page may be handling at once. */
export const MAX_UNANSWERED_MOTION = 4;
export const DEFAULT_QUALITY = 70;
export const RESIZE_DEBOUNCE_MS = 100;
export const MAX_FRAME_WIDTH = browserViewportBounds.width.maximum * RENDER_SCALE;
export const MAX_FRAME_HEIGHT = browserViewportBounds.height.maximum * RENDER_SCALE;
export const MAX_CLIPBOARD_CHARS = 1_048_576;

export interface FreezeEligibilityInput {
  readonly worktreeId: number;
  readonly activeWorktreeId: number | null;
  readonly activeUnpausedViewerCount: number;
  readonly devToolsAttachmentCount: number;
  readonly hasActiveDialog: boolean;
  readonly activeTransferCount: number;
  readonly hasAgentControl: boolean;
  readonly status: string;
}

/**
 * Pure freeze predicate per program design §4.4.
 * A durable target freezes iff it belongs to an inactive worktree, has zero unpaused viewers,
 * no attached DevTools, no active JS dialog, no in-flight file transfer, is not under agent
 * control, and is currently `ready`.
 */
export function shouldFreezeTarget(input: FreezeEligibilityInput): boolean {
  return (
    input.worktreeId !== input.activeWorktreeId &&
    input.activeUnpausedViewerCount === 0 &&
    input.devToolsAttachmentCount === 0 &&
    !input.hasActiveDialog &&
    input.activeTransferCount === 0 &&
    !input.hasAgentControl &&
    input.status === 'ready'
  );
}

const clamp = (value: number, bounds: { readonly minimum: number; readonly maximum: number }) =>
  Math.max(bounds.minimum, Math.min(bounds.maximum, value));

export function clampViewportDimensions(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } {
  const safeW = Number.isFinite(width) ? Math.round(width) : 1280;
  const safeH = Number.isFinite(height) ? Math.round(height) : 800;
  return {
    width: clamp(safeW, browserViewportBounds.width),
    height: clamp(safeH, browserViewportBounds.height),
  };
}

/**
 * Maps browser keyboard shortcuts to Chromium's CDP `commands` array for `Input.dispatchKeyEvent`.
 * CDP modifier bitmask: Alt = 1, Ctrl = 2, Meta = 4, Shift = 8.
 */
export function editingCommand(key: string, modifiers: number): readonly string[] | undefined {
  const hasAlt = (modifiers & 1) !== 0;
  const hasCtrl = (modifiers & 2) !== 0;
  const hasMeta = (modifiers & 4) !== 0;
  const hasShift = (modifiers & 8) !== 0;
  if (hasAlt) return undefined;

  const lower = key.toLowerCase();
  if ((hasCtrl || hasMeta) && !hasShift) {
    if (lower === 'c') return ['copy'];
    if (lower === 'x') return ['cut'];
  }
  if (hasMeta && !hasCtrl) {
    if (lower === 'a' && !hasShift) return ['selectAll'];
    if (lower === 'z') return hasShift ? ['redo'] : ['undo'];
    if (lower === 'y' && !hasShift) return ['redo'];
  }
  return undefined;
}

export interface ScreencastFramePayload {
  readonly data: Uint8Array;
}

export interface ScreencastBackend {
  readonly startScreencast: (options: ScreencastCapture) => Effect.Effect<void>;
  readonly stopScreencast: () => Effect.Effect<void>;
  readonly ackScreencastFrame: (sessionId: number) => Effect.Effect<void>;
  readonly captureScreenshot: (quality: number) => Effect.Effect<Uint8Array | null>;
}

export interface ScreencastConfig {
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
}

/** What Chromium is asked for. */
export interface ScreencastCapture extends ScreencastConfig {
  readonly everyNthFrame: 1 | 2;
}

export interface ScreencastController {
  readonly isActive: boolean;
  readonly currentConfig: ScreencastConfig | null;
  readonly lastFrame: Uint8Array | null;
  /** Starts or reconfigures the stream. An unchanged config is a no-op unless `restart` is set. */
  readonly start: (
    config: ScreencastConfig,
    options?: { readonly restart?: boolean },
  ) => Effect.Effect<void>;
  readonly stop: () => Effect.Effect<void>;
  /** Notes that the viewer pointed, pressed, scrolled or typed: what changes next is shown as early as possible. */
  readonly noteInput: () => Effect.Effect<void>;
  /** Bounds the frames Chromium streams. */
  readonly setMotionDetail: (level: MotionDetailLevel) => Effect.Effect<void>;
  readonly onScreencastFrame: (data: Uint8Array, sessionId: number) => Effect.Effect<void>;
  readonly pushCrispStill: (quality?: number) => Effect.Effect<void>;
}

/** `config` within `detail`, in the same shape. */
export function captureInMotion(config: ScreencastConfig, detail: MotionDetail): ScreencastCapture {
  const scale = Math.min(1, Math.sqrt(detail.maxPixels / (config.maxWidth * config.maxHeight)));
  return {
    maxWidth: Math.max(1, Math.round(config.maxWidth * scale)),
    maxHeight: Math.max(1, Math.round(config.maxHeight * scale)),
    quality: Math.min(config.quality, detail.quality),
    everyNthFrame: detail.everyNthFrame,
  };
}

const sameCapture = (a: ScreencastCapture | null, b: ScreencastCapture): boolean =>
  a !== null &&
  a.maxWidth === b.maxWidth &&
  a.maxHeight === b.maxHeight &&
  a.quality === b.quality &&
  a.everyNthFrame === b.everyNthFrame;

function bytesEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (a === null || a.byteLength !== b.byteLength) return false;
  return Buffer.compare(a, b) === 0;
}

/**
 * Drives `Page.startScreencast` and the crisp stills for one live browser target.
 *
 * Chromium takes about 8 ms per million pixels to hand over a frame, so what it streams stays within the motion budget
 * even at rest, and stills bring the page to full size. Reduced frames go out at once when they answer the viewer's input
 * or belong to motion. A lone one, such as a caret blinking, is held back for its still, so a page at rest never blurs.
 *
 * Chromium's frames are acknowledged on arrival: its compositor already stops at 60 a second, and each viewer's
 * frame window drops what that viewer cannot take. All background fibers live in `scope`, so closing the target interrupts
 * any pending settle still cleanly.
 */
export function createScreencastController(
  scope: Scope.Scope,
  backend: ScreencastBackend,
  deliverFrame: (frame: ScreencastFramePayload) => void,
): ScreencastController {
  let active = false;
  let config: ScreencastConfig | null = null;
  /** What Chromium captures now: `config` within the motion detail. */
  let captured: ScreencastCapture | null = null;
  let motionDetail: MotionDetailLevel = 0;
  let reduced = false;
  let moving = false;
  let lastInputAt = Number.NEGATIVE_INFINITY;
  /** A reduced frame not shown yet, because its still will replace it. */
  let heldFrame: Uint8Array | null = null;
  let framesSinceSettle = 0;
  let lastRawScreencastFrame: Uint8Array | null = null;
  let lastDeliveredFrame: Uint8Array | null = null;
  let settleFiber: Fiber.Fiber<void, never> | null = null;
  let stillFiber: Fiber.Fiber<void, never> | null = null;
  const lifecycleLock = Semaphore.makeUnsafe(1);

  const cancelStillFibers = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (settleFiber) {
        yield* Fiber.interrupt(settleFiber);
        settleFiber = null;
      }
      if (stillFiber) {
        yield* Fiber.interrupt(stillFiber);
        stillFiber = null;
      }
    });

  const captureAndDeliverStill = (quality: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!active) return;
      const bytes = yield* backend.captureScreenshot(quality).pipe(
        Effect.timeoutOption(Duration.millis(STILL_TIMEOUT_MS)),
        Effect.map((opt) => (opt._tag === 'Some' ? opt.value : null)),
        Effect.catch(() => Effect.succeed(null)),
      );
      if (!active) return;
      const frame = bytes && bytes.byteLength > 0 ? bytes : heldFrame;
      heldFrame = null;
      if (!frame || bytesEqual(lastDeliveredFrame, frame)) return;
      lastDeliveredFrame = frame;
      deliverFrame({ data: frame });
    });

  const captureFor = (full: ScreencastConfig): ScreencastCapture => {
    const capture = captureInMotion(full, MOTION_DETAILS[motionDetail]);
    reduced = !sameCapture(capture, { ...full, everyNthFrame: capture.everyNthFrame });
    // Skipping frames would lose the only one a page at rest may ever draw.
    return moving ? capture : { ...capture, everyNthFrame: 1 };
  };

  /** Brings Chromium's capture in line with the motion detail, if it differs. */
  const syncCapture = (): Effect.Effect<void> =>
    lifecycleLock.withPermits(1)(
      Effect.suspend(() => {
        if (!active || config === null) return Effect.void;
        const next = captureFor(config);
        if (sameCapture(captured, next)) return Effect.void;
        captured = next;
        // Uninterrupted, or a stop without its start would freeze the picture.
        return backend
          .stopScreencast()
          .pipe(Effect.andThen(backend.startScreencast(next)), Effect.uninterruptible);
      }),
    );

  const setMotionDetail = (level: MotionDetailLevel): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (motionDetail === level) return Effect.void;
      motionDetail = level;
      return syncCapture();
    });

  const noteInput = (): Effect.Effect<void> =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      lastInputAt = now;
    });

  /** Sharpens a page that stopped changing. */
  const settle = (quality: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(heldFrame ? HELD_FRAME_MS : SCREENCAST_SETTLE_MS));
      framesSinceSettle = 0;
      if (moving) {
        moving = false;
        // Its own fiber: a frame from the restarted capture reschedules, and so interrupts, this one.
        yield* syncCapture().pipe(Effect.forkIn(scope));
      }
      yield* captureAndDeliverStill(quality);
    });

  const scheduleSettleStill = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (settleFiber) {
        yield* Fiber.interrupt(settleFiber);
        settleFiber = null;
      }
      const quality = config?.quality ?? DEFAULT_QUALITY;
      settleFiber = yield* settle(quality).pipe(Effect.forkIn(scope));
    });

  const pushCrispStill = (quality = config?.quality ?? DEFAULT_QUALITY): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (stillFiber) {
        yield* Fiber.interrupt(stillFiber);
        stillFiber = null;
      }
      const fiber = yield* captureAndDeliverStill(quality).pipe(Effect.forkIn(scope));
      stillFiber = fiber;
    });

  const start: ScreencastController['start'] = (nextConfig, options) =>
    lifecycleLock.withPermits(1)(
      Effect.gen(function* () {
        const sameConfig =
          options?.restart !== true &&
          active &&
          config !== null &&
          config.maxWidth === nextConfig.maxWidth &&
          config.maxHeight === nextConfig.maxHeight &&
          config.quality === nextConfig.quality;
        if (sameConfig) return;

        if (active) {
          yield* cancelStillFibers();
          yield* backend.stopScreencast();
        }
        active = true;
        config = nextConfig;
        moving = false;
        heldFrame = null;
        captured = captureFor(nextConfig);
        framesSinceSettle = 0;
        lastRawScreencastFrame = null;
        lastDeliveredFrame = null;
        yield* backend.startScreencast(captured);
        yield* pushCrispStill(nextConfig.quality);
      }),
    );

  const stop = (): Effect.Effect<void> =>
    lifecycleLock.withPermits(1)(
      Effect.gen(function* () {
        yield* cancelStillFibers();
        if (!active) return;
        active = false;
        config = null;
        captured = null;
        moving = false;
        heldFrame = null;
        lastRawScreencastFrame = null;
        lastDeliveredFrame = null;
        yield* backend.stopScreencast();
      }),
    );

  const onScreencastFrame = (data: Uint8Array, sessionId: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Forked, so the event queue this runs on never waits for Chromium's answer.
      yield* backend.ackScreencastFrame(sessionId).pipe(Effect.forkIn(scope));
      // Chromium repeats a frame after `captureScreenshot` on an idle page.
      if (!active || bytesEqual(lastRawScreencastFrame, data)) return;
      lastRawScreencastFrame = data;
      const now = yield* Clock.currentTimeMillis;
      const expected =
        framesSinceSettle > 0 || heldFrame !== null || now - lastInputAt < INTERACTION_MS;
      if (reduced && lastDeliveredFrame !== null && !expected) {
        heldFrame = data;
        yield* scheduleSettleStill();
        return;
      }
      heldFrame = null;
      lastDeliveredFrame = data;
      deliverFrame({ data });
      framesSinceSettle += 1;
      if (!moving && framesSinceSettle >= MOTION_AFTER_FRAMES) {
        moving = true;
        yield* syncCapture().pipe(Effect.forkIn(scope));
      }
      yield* scheduleSettleStill();
    });

  return {
    get isActive() {
      return active;
    },
    get currentConfig() {
      return config;
    },
    get lastFrame() {
      return lastDeliveredFrame;
    },
    start,
    stop,
    noteInput,
    setMotionDetail,
    onScreencastFrame,
    pushCrispStill,
  };
}
