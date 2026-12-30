import {
  browserDevicePresetSizes,
  type BrowserViewportState,
  type SetBrowserDevicePresetInput,
} from '@isagi/shared/contracts';

import { clampViewportDimensions, RENDER_SCALE } from './screencast.js';

type Size = { readonly width: number; readonly height: number };

/**
 * The viewport a preset request produces. The orientation follows the final size, so a device dragged wider than it
 * is tall can never report portrait; a square size keeps the requested one.
 */
export function presetViewport(
  input: SetBrowserDevicePresetInput,
  responsiveSize: Size,
): BrowserViewportState {
  if (input.presetId === 'responsive') {
    return {
      ...clampViewportDimensions(responsiveSize.width, responsiveSize.height),
      deviceScaleFactor: RENDER_SCALE,
      presetId: 'responsive',
      orientation: 'portrait',
      mobile: false,
    };
  }
  const preset = browserDevicePresetSizes[input.presetId];
  const upright = input.orientation === 'portrait';
  const { width, height } = clampViewportDimensions(
    input.width ?? (upright ? preset.width : preset.height),
    input.height ?? (upright ? preset.height : preset.width),
  );
  return {
    width,
    height,
    deviceScaleFactor: RENDER_SCALE,
    presetId: input.presetId,
    orientation: width === height ? input.orientation : width > height ? 'landscape' : 'portrait',
    mobile: true,
  };
}
