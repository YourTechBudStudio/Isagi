import { Clock, Duration, Effect, Fiber, Semaphore, type Scope } from 'effect';

import { browserViewportBounds } from '@isagi/shared/contracts';

import { SCREENCAST_ACK_INTERVAL_MS } from './frame-window.js';

export const RENDER_SCALE = 2;
export const SCREENCAST_SETTLE_MS = 200;
export const STILL_TIMEOUT_MS = 3_000;
export const CDP_CONTROL_TIMEOUT_MS = 1_500;
/** Bounds one input command, so input to a page paused in DevTools never hangs its handler. */
export const INPUT_TIMEOUT_MS = 3_000;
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
  /** Release Chromium's screencast slot (ref-counted across viewers and paced at >= 33 ms). */
  readonly ack: Effect.Effect<void>;
}

export interface ScreencastBackend {
  readonly startScreencast: (options: {
    readonly maxWidth: number;
    readonly maxHeight: number;
    readonly quality: number;
  }) => Effect.Effect<void>;
  readonly stopScreencast: () => Effect.Effect<void>;
  readonly ackScreencastFrame: (sessionId: number) => Effect.Effect<void>;
  readonly captureScreenshot: (quality: number) => Effect.Effect<Uint8Array | null>;
}

export interface ScreencastConfig {
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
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
  readonly onScreencastFrame: (data: Uint8Array, sessionId: number) => Effect.Effect<void>;
  readonly pushCrispStill: (quality?: number) => Effect.Effect<void>;
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (a === null || a.byteLength !== b.byteLength) return false;
  return Buffer.compare(a, b) === 0;
}

/**
 * Drives `Page.startScreencast`, 33 ms ACK pacing, and 200 ms post-motion crisp stills for one
 * live browser target. All background fibers live in `scope`, so closing the target interrupts
 * any pending settle still cleanly.
 */
export function createScreencastController(
  scope: Scope.Scope,
  backend: ScreencastBackend,
  deliverFrame: (frame: ScreencastFramePayload) => number,
): ScreencastController {
  let active = false;
  let config: ScreencastConfig | null = null;
  let nextAckAt = 0;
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
      if (!active || !bytes || bytes.byteLength === 0) return;
      if (bytesEqual(lastDeliveredFrame, bytes)) return;
      lastDeliveredFrame = bytes;
      deliverFrame({ data: bytes, ack: Effect.void });
    });

  const scheduleSettleStill = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (settleFiber) {
        yield* Fiber.interrupt(settleFiber);
        settleFiber = null;
      }
      const quality = config?.quality ?? DEFAULT_QUALITY;
      const fiber = yield* Effect.sleep(Duration.millis(SCREENCAST_SETTLE_MS)).pipe(
        Effect.andThen(captureAndDeliverStill(quality)),
        Effect.forkIn(scope),
      );
      settleFiber = fiber;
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
        lastRawScreencastFrame = null;
        lastDeliveredFrame = null;
        yield* backend.startScreencast(nextConfig);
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
        lastRawScreencastFrame = null;
        lastDeliveredFrame = null;
        yield* backend.stopScreencast();
      }),
    );

  const onScreencastFrame = (data: Uint8Array, sessionId: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!active) {
        yield* backend.ackScreencastFrame(sessionId);
        return;
      }

      let remaining = 0;
      let acked = false;
      const sendPacedAck = Effect.gen(function* () {
        if (acked) return;
        acked = true;
        // Reserve the next 33 ms ACK slot synchronously before sleeping so concurrent ACKs
        // are serialized at ~30 fps instead of computing the same wait and firing together.
        const now = yield* Clock.currentTimeMillis;
        const ackAt = Math.max(now, nextAckAt);
        nextAckAt = ackAt + SCREENCAST_ACK_INTERVAL_MS;
        const waitMs = ackAt - now;
        if (waitMs > 0) {
          yield* Effect.sleep(Duration.millis(waitMs));
        }
        yield* backend.ackScreencastFrame(sessionId);
      });

      // Drop byte-identical screencast frames (including Chromium echoes triggered by
      // `captureScreenshot` on an idle page) while still acking Chromium on a forked fiber
      // so the shared event queue never sleeps inline on duplicate frames.
      if (bytesEqual(lastRawScreencastFrame, data)) {
        yield* Effect.forkIn(sendPacedAck, scope);
        return;
      }

      lastRawScreencastFrame = data;
      lastDeliveredFrame = data;

      const releaseOne = Effect.suspend(() => {
        remaining -= 1;
        if (remaining > 0) return Effect.void;
        return sendPacedAck;
      });

      let delivered = 0;
      let deferredCount = 0;
      let dispatching = true;
      const wrappedAck = Effect.suspend(() => {
        if (dispatching) {
          return Effect.sync(() => {
            deferredCount += 1;
          });
        }
        return releaseOne;
      });

      delivered = deliverFrame({ data, ack: wrappedAck });
      dispatching = false;
      remaining = delivered - deferredCount;
      if (remaining <= 0) {
        yield* sendPacedAck;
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
    onScreencastFrame,
    pushCrispStill,
  };
}
