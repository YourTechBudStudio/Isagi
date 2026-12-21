export const MIN_WINDOW_WIDTH = 900;
export const MIN_WINDOW_HEIGHT = 600;

export interface WindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Computes the initial window rectangle from the active display's work area
 * (excluding the macOS menu bar and Dock/taskbar), clamping to the minimum
 * supported size without entering fullscreen.
 */
export function initialWindowBounds(workArea: WindowBounds): WindowBounds {
  return {
    x: workArea.x,
    y: workArea.y,
    width: Math.max(workArea.width, MIN_WINDOW_WIDTH),
    height: Math.max(workArea.height, MIN_WINDOW_HEIGHT),
  };
}
