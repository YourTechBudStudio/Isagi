/** Turns a context reading into the tray's 100 tiles. */
import type { ContextGroupWire } from '@isagi/shared/contracts';

export const TRAY_TILES = 100;
export const TRAY_COLUMNS = 20;
export const TRAY_ROWS = TRAY_TILES / TRAY_COLUMNS;

/** What a tile holds: a reported group, or `used` when the harness reports only a total. */
export type TrayKind = ContextGroupWire['kind'] | 'used';

export interface TrayPart {
  readonly kind: TrayKind;
  readonly tokens: number;
}

/** Fixed parts first and the conversation last, so a compaction empties the tray from the right. */
const order: readonly TrayKind[] = [
  'fixed',
  'system',
  'tools',
  'memory',
  'other',
  'summary',
  'conversation',
  'used',
];

export function trayParts(
  tokens: number,
  groups: readonly ContextGroupWire[] | null,
): readonly TrayPart[] {
  const parts = (groups ?? []).filter((group) => group.tokens > 0);
  if (parts.length === 0) return tokens > 0 ? [{ kind: 'used', tokens }] : [];
  return [...parts].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/**
 * One entry per tile, filled in reading order of the window. The filled count is the used share of
 * `scale`, and the parts divide exactly that many (largest remainder), so the legend's groups can't
 * add up to more tiles than the total.
 */
export function trayTiles(
  tokens: number,
  parts: readonly TrayPart[],
  scale: number,
): readonly (TrayKind | null)[] {
  const empty = Array.from({ length: TRAY_TILES }, () => null);
  const sum = parts.reduce((total, part) => total + part.tokens, 0);
  if (scale <= 0 || tokens <= 0 || sum <= 0) return empty;
  const filled = Math.min(TRAY_TILES, Math.max(1, Math.round((tokens / scale) * TRAY_TILES)));
  const shares = parts.map((part, index) => {
    const exact = (part.tokens / sum) * filled;
    return { index, kind: part.kind, count: Math.floor(exact), rest: exact % 1 };
  });
  let spare = filled - shares.reduce((total, share) => total + share.count, 0);
  for (const share of [...shares].sort((a, b) => b.rest - a.rest || a.index - b.index)) {
    if (spare <= 0) break;
    share.count += 1;
    spare -= 1;
  }
  const tiles: (TrayKind | null)[] = shares.flatMap((share) =>
    Array.from({ length: share.count }, () => share.kind),
  );
  return [...tiles, ...empty].slice(0, TRAY_TILES);
}
