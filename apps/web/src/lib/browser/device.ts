import {
  type BrowserDevicePresetId,
  browserDevicePresetSizes,
  type BrowserOrientation,
  browserViewportBounds,
  type BrowserViewportState,
  type SetBrowserDevicePresetInput,
} from '@isagi/shared/contracts';

export type DevicePresetId = Exclude<BrowserDevicePresetId, 'responsive'>;

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** In menu order. */
export const DEVICE_PRESETS = (Object.keys(browserDevicePresetSizes) as DevicePresetId[]).map(
  (id) => ({ id, ...browserDevicePresetSizes[id] }),
);

const clamp = (value: number, bounds: { readonly minimum: number; readonly maximum: number }) =>
  Math.round(Math.min(bounds.maximum, Math.max(bounds.minimum, value)));

/** Clamped as the runtime will, so a drag outline never promises a size the page will not get. */
export const clampDeviceSize = (size: Size): Size => ({
  width: clamp(size.width, browserViewportBounds.width),
  height: clamp(size.height, browserViewportBounds.height),
});

/** An emulated device: the preset it started from and its current size. */
export interface DeviceView extends Size {
  readonly presetId: DevicePresetId;
  readonly orientation: BrowserOrientation;
}

export const DEFAULT_DEVICE = presetDevice('mobile_standard');

export function deviceOf(viewport: BrowserViewportState | null | undefined): DeviceView | null {
  if (!viewport || viewport.presetId === 'responsive') return null;
  const { presetId, orientation, width, height } = viewport;
  return { presetId, orientation, width, height };
}

export function presetDevice(presetId: DevicePresetId): DeviceView {
  return { presetId, orientation: 'portrait', ...browserDevicePresetSizes[presetId] };
}

/** The same device at another size. A square keeps the orientation it had. */
export function resizedDevice(device: DeviceView, size: Size): DeviceView {
  const next = clampDeviceSize(size);
  const orientation =
    next.width === next.height
      ? device.orientation
      : next.width > next.height
        ? 'landscape'
        : 'portrait';
  return { ...device, ...next, orientation };
}

export function rotatedDevice(device: DeviceView): DeviceView {
  return resizedDevice(
    { ...device, orientation: device.orientation === 'portrait' ? 'landscape' : 'portrait' },
    { width: device.height, height: device.width },
  );
}

/** Whether the size is no orientation of the preset it started from. */
export function isCustomSize(device: DeviceView): boolean {
  const preset = presetDevice(device.presetId);
  const long = Math.max(device.width, device.height);
  const short = Math.min(device.width, device.height);
  return (
    long !== Math.max(preset.width, preset.height) ||
    short !== Math.min(preset.width, preset.height)
  );
}

export const presetInput = (device: DeviceView | null): SetBrowserDevicePresetInput =>
  device ?? { presetId: 'responsive', orientation: 'portrait', width: null, height: null };

/**
 * Sends one pane's device changes in the order they were made, one at a time, keeping only the newest of those still
 * waiting. A late drag or preset therefore can never undo a newer choice, least of all the return to pane size.
 */
export interface DeviceSender {
  /** Settles once this change, or the newer one that replaced it, has been answered. */
  readonly send: (next: DeviceView | null) => Promise<void>;
  /** What the pane last asked for and is still waiting on; `undefined` when nothing is on its way. */
  readonly pending: () => DeviceView | null | undefined;
  /** Another viewer turned the device off: forget a waiting change that assumed it was on. */
  readonly deviceTurnedOff: () => void;
}

export function createDeviceSender(
  apply: (input: SetBrowserDevicePresetInput) => Promise<unknown>,
): DeviceSender {
  let inFlight: { readonly device: DeviceView | null } | null = null;
  let waiting: { readonly device: DeviceView | null; readonly turnsOn: boolean } | null = null;
  let running: Promise<void> | null = null;

  const drain = async () => {
    try {
      while (waiting) {
        inFlight = waiting;
        waiting = null;
        await apply(presetInput(inFlight.device));
      }
    } finally {
      inFlight = null;
      waiting = null;
      running = null;
    }
  };
  const pending = () => (waiting ?? inFlight)?.device;

  return {
    send: (device) => {
      // Turning the device on is a choice of its own; anything else only changes a device that is on.
      waiting = { device, turnsOn: device !== null && pending() === null };
      running ??= drain();
      return running;
    },
    pending,
    deviceTurnedOff: () => {
      if (waiting?.device && !waiting.turnsOn) waiting = null;
    },
  };
}
