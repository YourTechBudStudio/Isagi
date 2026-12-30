import type { DevicePresetId, DeviceView } from '../../lib/browser/device.js';

/** A device's hardware, in the device's own pixels and upright; landscape turns it left. */
export interface Hardware {
  /** Bezel at the ends (top and bottom upright) and at the sides. */
  readonly end: number;
  readonly side: number;
  readonly screenRadius: number;
  readonly bodyRadius: number;
  readonly homeButton: boolean;
  readonly camera: 'slit' | 'dot';
  /** Side buttons as [edge, distance from the top, length], upright. */
  readonly buttons: readonly (readonly ['left' | 'right', number, number])[];
}

const phoneButtons = [
  ['left', 150, 56],
  ['left', 220, 56],
  ['right', 180, 88],
] as const;

const HARDWARE: Record<DevicePresetId, Hardware> = {
  mobile_standard: {
    end: 16,
    side: 16,
    screenRadius: 38,
    bodyRadius: 54,
    homeButton: false,
    camera: 'slit',
    buttons: phoneButtons,
  },
  mobile_compact: {
    end: 72,
    side: 16,
    screenRadius: 3,
    bodyRadius: 50,
    homeButton: true,
    camera: 'slit',
    buttons: phoneButtons,
  },
  tablet_standard: {
    end: 32,
    side: 32,
    screenRadius: 14,
    bodyRadius: 44,
    homeButton: false,
    camera: 'dot',
    buttons: [['right', 90, 60]],
  },
  tablet_large: {
    end: 32,
    side: 32,
    screenRadius: 14,
    bodyRadius: 44,
    homeButton: false,
    camera: 'dot',
    buttons: [['right', 90, 60]],
  },
};

export function deviceFrame(device: DeviceView) {
  const hardware = HARDWARE[device.presetId];
  const landscape = device.width > device.height;
  return {
    hardware,
    landscape,
    x: landscape ? hardware.end : hardware.side,
    y: landscape ? hardware.side : hardware.end,
  };
}

export type DeviceFrame = ReturnType<typeof deviceFrame>;
