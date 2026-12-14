import type { Effect } from 'effect';

import type { LaunchPtyProcessInput } from '../../../pty-processes/index.js';
import type {
  LaunchablePlan,
  Observe,
  ObservedSession,
  ProgramStatusCaptureView,
  Readiness,
  RecordedReport,
} from '../../contract.js';
import type { SessionFolder } from '../../ledger.js';
import type { ParsedReport } from '../../observation/program-status.js';
import type { HarnessAdapterError, HarnessLaunchOptions } from '../../types.js';

export interface TerminalLaunchContext extends HarnessLaunchOptions {
  readonly resume: LaunchablePlan;
  readonly folder: SessionFolder;
  readonly dataRoot: string;
  readonly envForProcess: (input: {
    readonly ptyProcessId: number;
  }) => Effect.Effect<NodeJS.ProcessEnv>;
}

export interface TerminalDriver {
  readonly launch: (
    session: ObservedSession,
    context: TerminalLaunchContext,
  ) => Effect.Effect<LaunchPtyProcessInput, HarnessAdapterError>;
  readonly observe: Observe;
  /** Pure. The one readiness rule: observe's `Ready`, its turn-start classification and admission all call it. */
  readonly readiness: (
    lines: readonly RecordedReport[],
    capture: ProgramStatusCaptureView,
  ) => Readiness;
  /**
   * Pure. Reports that are not the main agent's status; `observe` drops them. Admission reads the observations, so it
   * never sees them either.
   */
  readonly ignoreReport?: (report: ParsedReport) => boolean;
}
