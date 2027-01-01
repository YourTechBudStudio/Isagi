/** Which cells a long-press selects, and how dragging extends it. Rows are buffer rows. */

export interface Cell {
  readonly column: number;
  readonly row: number;
}

/** Both ends included; `start` is never after `end`. */
export interface CellRange {
  readonly start: Cell;
  readonly end: Cell;
}

/** The characters that end a word. Paths, flags, URLs and branch names stay whole. */
const SEPARATORS = new Set([...' \t()[]{}\'"`<>,;│|']);

/**
 * The word at `column` in a row given as one string per cell. The second cell of a wide character is
 * empty and belongs to the character before it. A press on a gap selects just that cell.
 */
export function wordAt(cells: readonly string[], column: number): { start: number; end: number } {
  const at = Math.max(0, Math.min(cells.length - 1, column));
  const inWord = (index: number): boolean => {
    const cell = cells[index];
    if (cell === undefined) return false;
    return cell === '' ? index > 0 && inWord(index - 1) : !SEPARATORS.has(cell);
  };
  if (!inWord(at)) return { start: at, end: at };
  let start = at;
  let end = at;
  while (inWord(start - 1)) start -= 1;
  while (inWord(end + 1)) end += 1;
  return { start, end };
}

/** From the word first pressed to the word under the finger, in either direction. */
export function spanning(anchor: CellRange, current: CellRange): CellRange {
  return {
    start: before(current.start, anchor.start) ? current.start : anchor.start,
    end: before(anchor.end, current.end) ? current.end : anchor.end,
  };
}

/** The arguments of xterm's `select` for a range. */
export function selectArguments(
  range: CellRange,
  columns: number,
): { readonly column: number; readonly row: number; readonly length: number } {
  return {
    column: range.start.column,
    row: range.start.row,
    length: (range.end.row - range.start.row) * columns + range.end.column - range.start.column + 1,
  };
}

const before = (left: Cell, right: Cell) =>
  left.row < right.row || (left.row === right.row && left.column < right.column);
