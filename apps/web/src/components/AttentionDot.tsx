import type { AttentionState } from '../lib/workspace/types.js';
import { Tooltip } from './Tooltip.js';

/**
 * The single calm attention signal used across the shell (rail, tabs, agents,
 * commands). Working breathes, waiting glows softly, idle/error are still.
 * Never loud — the user must not be yanked out of flow.
 *
 * The 7px dot carries a dry tooltip naming its state, so the color mapping is
 * learnable and the signal does not depend on hue alone (accessibility). The
 * trigger has an enlarged invisible hit area; the visible dot is decorative.
 *
 * On a tool icon or stack it becomes a corner badge instead (`variant="badge"`),
 * hidden while idle so a quiet surface shows only its tools.
 */

const STATE_STYLES: Record<AttentionState, string> = {
  working: 'bg-working animate-breathe',
  waiting: 'bg-waiting animate-glow',
  idle: 'bg-idle',
  error: 'bg-error',
};

const STATE_LABELS: Record<AttentionState, string> = {
  working: 'Working',
  waiting: 'Waiting on you',
  idle: 'Idle',
  error: 'Error',
};

export function AttentionDot({
  state,
  variant = 'inline',
}: {
  state: AttentionState;
  /**
   * `inline` sits in a row's flow and always shows, idle included. `badge` pins
   * to the bottom-right corner of the nearest positioned ancestor (an icon tile
   * or stack), shows only when something is happening, and relies on the
   * ancestor cutting `attentionBadgeCutout` out of its cards for its ring.
   */
  variant?: 'inline' | 'badge';
}) {
  if (variant === 'badge' && state === 'idle') {
    return null;
  }
  return (
    <Tooltip label={STATE_LABELS[state]}>
      <span
        role="img"
        aria-label={STATE_LABELS[state]}
        data-attention-badge={variant === 'badge' ? state : undefined}
        className={
          variant === 'badge'
            ? // The 7px dot lands 1px past the corner; the padding is the hit area.
              'absolute -right-1.25 -bottom-1.25 z-10 grid place-items-center p-1'
            : '-m-1 grid flex-none place-items-center p-1'
        }
      >
        <span aria-hidden className={`block size-1.75 rounded-full ${STATE_STYLES[state]}`} />
      </span>
    </Tooltip>
  );
}
