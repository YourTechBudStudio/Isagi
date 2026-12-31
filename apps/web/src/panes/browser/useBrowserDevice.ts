import { useEffect, useMemo, useRef } from 'react';

import type { BrowserViewportState, SetBrowserDevicePresetInput } from '@isagi/shared/contracts';

import {
  createDeviceSender,
  DEFAULT_DEVICE,
  deviceOf,
  presetDevice,
  resizedDevice,
  rotatedDevice,
  type DevicePresetId,
  type DeviceView,
  type Size,
} from '../../lib/browser/device.js';

export interface BrowserDevice {
  /** The device every viewer sees, or `null` for a pane-sized page. */
  readonly view: DeviceView | null;
  readonly toggle: () => void;
  readonly off: () => void;
  readonly choose: (presetId: DevicePresetId) => void;
  readonly resize: (size: Size) => Promise<void>;
  readonly rotate: () => void;
}

/**
 * Device mode for one pane. What is shown always comes from the page's shared state, so it follows other viewers too;
 * the pane only remembers the last device it saw, to return to it.
 */
export function useBrowserDevice(input: {
  readonly viewport: BrowserViewportState | null;
  readonly apply: (input: SetBrowserDevicePresetInput) => Promise<unknown>;
}): BrowserDevice {
  const applyRef = useRef(input.apply);
  applyRef.current = input.apply;
  const sender = useMemo(() => createDeviceSender((next) => applyRef.current(next)), []);

  const view = deviceOf(input.viewport);
  const viewRef = useRef(view);
  viewRef.current = view;
  const last = useRef<DeviceView>(DEFAULT_DEVICE);
  if (view) last.current = view;

  const on = view !== null;
  const wasOn = useRef(on);
  useEffect(() => {
    if (wasOn.current && !on) sender.deviceTurnedOff();
    wasOn.current = on;
  }, [on, sender]);

  return useMemo(() => {
    /** The device as it will be once everything already asked for has happened. */
    const upcoming = () => {
      const pending = sender.pending();
      return pending === undefined ? viewRef.current : pending;
    };
    /** Changes a device that is on. A late change after it was turned off does nothing. */
    const change = async (next: (device: DeviceView) => DeviceView) => {
      const device = upcoming();
      if (device) await sender.send(next(device));
    };
    const off = () => void sender.send(null);
    return {
      view,
      off,
      toggle: () => (upcoming() ? off() : void sender.send(last.current)),
      choose: (presetId) => void change(() => presetDevice(presetId)),
      resize: (size) => change((device) => resizedDevice(device, size)),
      rotate: () => void change(rotatedDevice),
    };
    // `view` is compared by value: the stream sends a new object with every state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sender, view?.presetId, view?.orientation, view?.width, view?.height]);
}
