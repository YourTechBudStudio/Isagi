/** The arithmetic of scrolling a terminal with a finger: whole rows, and how long programs glide. */

/** Programs that redraw for every step get a shorter glide than `GLIDE_MS`. */
export const PROGRAM_GLIDE_MS = 90;

/** Turns pixels into whole rows and keeps the remainder, so slow drags still add up. */
export interface RowAccumulator {
  readonly add: (pixels: number, rowHeight: number) => number;
}

export function createRowAccumulator(): RowAccumulator {
  let rest = 0;
  return {
    add: (pixels, rowHeight) => {
      if (rowHeight <= 0) return 0;
      rest += pixels;
      const rows = Math.trunc(rest / rowHeight);
      rest -= rows * rowHeight;
      return rows;
    },
  };
}
