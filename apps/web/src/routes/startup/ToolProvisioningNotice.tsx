import { Button } from '../../components/Button.js';
import { toolProvisioningCopy } from '../../copy/index.js';
import { BootActions, BootBody, BootTitle, DiagnosticChip } from './StartupSurfaces.js';
import { provisioningStatus, type ToolProvisioningStep } from './tool-provisioning.js';

/**
 * The blocker shown once a tool has failed: what failed, one Retry for everything retryable, and a
 * quiet line for a tool that is still on its way. Nothing failed means the loader's status line
 * already says it all, so this is not rendered.
 */
export function ToolProvisioningNotice({
  steps,
}: {
  readonly steps: readonly ToolProvisioningStep[];
}) {
  const failed = steps.filter((step) => step.state.status === 'failed');
  const retryable = failed.filter((step) => step.retryable);
  const idle = retryable.filter((step) => !step.retrying);
  const moving = provisioningStatus(steps);
  const several = failed.length > 1;

  return (
    <>
      {several ? <BootTitle>{toolProvisioningCopy.severalFailed}</BootTitle> : null}
      {failed.map((step) => (
        <ToolFailure key={step.id} step={step} several={several} />
      ))}
      {retryable.length > 0 ? (
        <BootActions>
          <Button
            variant="primary"
            size="sm"
            disabled={idle.length === 0}
            onClick={() => idle.forEach((step) => step.onRetry())}
          >
            {idle.length === 0 ? toolProvisioningCopy.retrying : toolProvisioningCopy.retry}
          </Button>
        </BootActions>
      ) : null}
      {moving ? <p className="mt-5 font-mono text-[12px] text-fg-subtle">{moving}</p> : null}
    </>
  );
}

/** One failure: the blocker's own heading when alone, a named paragraph when there are several. */
function ToolFailure({
  step,
  several,
}: {
  readonly step: ToolProvisioningStep;
  readonly several: boolean;
}) {
  if (step.state.status !== 'failed') return null;
  return (
    <div className={`flex flex-col items-center ${several ? 'mt-3' : ''}`}>
      {several ? (
        <BootBody>
          <strong className="font-semibold text-fg">{step.label}.</strong> {step.failureTitle}{' '}
          {step.failureBody}
        </BootBody>
      ) : (
        <>
          <BootTitle>{step.failureTitle}</BootTitle>
          <BootBody>{step.failureBody}</BootBody>
        </>
      )}
      <DiagnosticChip tone="muted">
        {step.state.reason}
        {step.state.diagnostic ? ` · ${step.state.diagnostic}` : null}
      </DiagnosticChip>
      {step.retryError ? (
        <p className="mt-3 max-w-[72ch] font-mono text-[11.5px] leading-relaxed text-error">
          {toolProvisioningCopy.retryFailed} · {step.retryError}
        </p>
      ) : null}
    </div>
  );
}
