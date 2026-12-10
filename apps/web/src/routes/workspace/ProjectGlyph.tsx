import type { AccentColor } from '../../lib/workspace/types.js';

const ACCENT_TONE: Record<AccentColor, string> = {
  blue: 'border border-blue/28 bg-blue/16 text-blue',
  violet: 'border border-violet/28 bg-violet/16 text-violet',
  amber: 'border border-amber/28 bg-amber/16 text-amber',
  green: 'border border-green/28 bg-green/16 text-green',
  cyan: 'border border-cyan/28 bg-cyan/16 text-cyan',
  red: 'border border-red/28 bg-red/16 text-red',
};

const BASE = 'grid size-5 place-items-center rounded-[6px] font-display text-[10px] font-bold';

/**
 * A project's rail glyph — the small lettered square that sits at the head of a
 * project's row. Two variants: `connected` (a soft tinted wash with matching
 * accent ink) and `disconnected` (a dashed error outline). Both live here so
 * the Active and Disconnected sections of the rail can't drift apart visually.
 */
export function ProjectGlyph(
  props: { glyph: string } & ({ accent: AccentColor } | { disconnected: true }),
) {
  const variant =
    'disconnected' in props
      ? 'border border-dashed border-error/55 text-error'
      : ACCENT_TONE[props.accent];
  return <span className={`${BASE} ${variant}`}>{props.glyph}</span>;
}
