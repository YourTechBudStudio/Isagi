import type { FluidcastHandoffFailure } from '@isagi/shared/contracts';

/** The diagnostic detail a failed switch to Fluidcast carries, whichever stage failed. */
export function failureDetail(failure: FluidcastHandoffFailure): string {
  switch (failure.code) {
    case 'fluidcast_session_unreadable':
    case 'fluidcast_start_failed':
      return failure.reason;
    case 'terminal_stop_failed':
    case 'fluidcast_preparation_failed':
      return failure.diagnostic;
  }
}
