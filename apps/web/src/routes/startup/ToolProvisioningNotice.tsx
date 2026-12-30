import type { ToolState } from '@isagi/shared/contracts';

import { Button } from '../../components/Button.js';
import { toolProvisioningCopy } from '../../copy/index.js';
import { BootBody, BootTitle } from './StartupSurfaces.js';

export interface ToolProvisioningStep {
  readonly id: string;
  readonly label: string;
  readonly state: ToolState;
  readonly statusText: string | null;
  readonly failureTitle: string | null;
  readonly failureBody: string | null;
  readonly retryable: boolean;
  readonly retrying: boolean;
  /**
   * A retry whose *request* failed. The projection above still describes the
   * download; without this line the button would appear to do nothing when the
   * connection drops or the runtime refuses (ADR 0004).
   */
  readonly retryError: string | null;
  readonly onRetry: () => void;
}

/**
 * One tool's provisioning step on the boot surface.
 *
 * When only one tool exists, `showHeading` is false so the single-tool failure
 * screen keeps its exact existing hierarchy. With multiple tools, each step
 * carries its own overline heading, status or failure copy, diagnostic, and
 * independent Retry control.
 */
export function ToolProvisioningNotice({
  step,
  showHeading,
}: {
  readonly step: ToolProvisioningStep;
  readonly showHeading: boolean;
}) {
  if (step.state.status !== 'failed') {
    return (
      <div className="flex w-full max-w-[52ch] items-baseline justify-between gap-4 border-b border-line/20 py-2.5">
        <span className="text-[12px] font-medium tracking-[0.02em] text-fg-subtle uppercase">
          {step.label}
        </span>
        <span className="font-mono text-[12px] text-fg-muted">
          {step.state.status === 'ready' ? toolProvisioningCopy.ready : step.statusText}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center">
      {showHeading ? (
        <p className="mt-4 text-[12px] font-medium tracking-[0.02em] text-fg-subtle uppercase">
          {step.label}
        </p>
      ) : null}
      <BootTitle>{step.failureTitle}</BootTitle>
      <BootBody>{step.failureBody}</BootBody>
      <p
        data-slot="diagnostic-chip"
        className="mt-3.5 max-w-[72ch] overflow-x-auto rounded-sm border border-error/24 bg-error/8 px-3 py-2 text-left font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-error"
      >
        {step.state.reason}
        {step.state.diagnostic ? ` · ${step.state.diagnostic}` : null}
      </p>
      {step.retryError ? (
        <p className="mt-3 max-w-[72ch] text-left font-mono text-[11.5px] leading-relaxed text-error">
          {toolProvisioningCopy.retryFailed} · {step.retryError}
        </p>
      ) : null}
      {step.retryable ? (
        <div className="mt-5 flex gap-2.5">
          <Button variant="primary" size="sm" disabled={step.retrying} onClick={step.onRetry}>
            {step.retrying ? toolProvisioningCopy.retrying : toolProvisioningCopy.retry}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
