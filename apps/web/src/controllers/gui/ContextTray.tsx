import type { CSSProperties } from 'react';

import { TRAY_COLUMNS, TRAY_ROWS, type TrayKind } from '../../lib/chat/context-tray.js';

/** `unknown` is an outlined tile: the harness hasn't said what is there. */
export type TrayTile = TrayKind | 'unknown' | null;

export interface ContextTrayProps {
  readonly tiles: readonly TrayTile[];
  readonly label: string;
  /** `running` makes the conversation's tiles breathe; `settling` sweeps them to the new fill. */
  readonly motion?: 'enter' | 'running' | 'settling' | undefined;
  /** The bar that presses the conversation down while it compacts, and rests at the new fill. */
  readonly press?: boolean | undefined;
  readonly highlight?: TrayKind | null | undefined;
  /** Where auto-compact starts, 0–1 of the window. */
  readonly autoCompact?: number | null | undefined;
  readonly autoCompactTitle?: string | undefined;
}

/**
 * The context window as 100 tiles, filled column by column. Each tile keeps its element whatever it
 * holds, so a compaction changes the tiles in place instead of drawing a second tray.
 */
export function ContextTray({
  tiles,
  label,
  motion,
  press = false,
  highlight = null,
  autoCompact = null,
  autoCompactTitle,
}: ContextTrayProps) {
  const filledColumns = Math.ceil(tiles.filter((tile) => tile !== null).length / TRAY_ROWS);
  return (
    <div
      className="ctx-tray"
      role="img"
      aria-label={label}
      data-motion={motion}
      data-dim={highlight === null ? undefined : 'true'}
    >
      {Array.from({ length: TRAY_ROWS }, (_, row) =>
        Array.from({ length: TRAY_COLUMNS }, (_unused, column) => {
          const kind = tiles[column * TRAY_ROWS + row] ?? null;
          return (
            <span
              key={`${row}:${column}`}
              className="ctx-tile"
              data-kind={kind ?? undefined}
              data-hi={kind !== null && kind === highlight ? 'true' : undefined}
              style={{ '--c': column, '--r': row } as CSSProperties}
            />
          );
        }),
      )}
      {autoCompact !== null ? (
        <span
          className="ctx-tray-mark"
          title={autoCompactTitle}
          style={{ '--at': autoCompact } as CSSProperties}
        />
      ) : null}
      {press ? (
        <span
          className="ctx-tray-press"
          style={
            {
              '--at': motion === 'settling' ? filledColumns / TRAY_COLUMNS : 1,
            } as CSSProperties
          }
        />
      ) : null}
    </div>
  );
}
