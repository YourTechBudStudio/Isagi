import type { DocsReconciliationResult } from '@isagi/shared/contracts';

import { ToolGlyph } from '../../components/ToolIcons.js';
import { docsResultCopy, onboardingCopy } from '../../copy/index.js';
import { docsResultRetryable, type DocsIntent } from '../../lib/control-plane/policy-form.js';
import { harnessLabel } from '../../lib/harness-labels.js';
import { BackButton, InlineError, StepFooter, StepHead } from './OnboardingChrome.js';

const copy = onboardingCopy.skills;
const results = onboardingCopy.results;

/** A committed setup whose docs reconciliation needs the user: what Screen 3 annotates. */
export interface SkillsAttention {
  readonly result: DocsReconciliationResult;
  /** The config changed again while this was saving; the result shown is the current one. */
  readonly superseded: boolean;
}

/**
 * Screen 3: the isagi-docs choice and Launch. After a commit whose docs reconciliation did not fully
 * succeed, the same screen shows what happened per harness, with Retry (where repeating could
 * help) and Open workspace; continuing silently would present a degraded setup as success.
 */
export function OnboardingSkillsStep({
  docsIntent,
  enabledCount,
  attention,
  commitError,
  saving,
  retrying,
  navDisabled,
  docsDisabled,
  onToggleDocs,
  onBack,
  onLaunch,
  onRetry,
  onOpenWorkspace,
}: {
  docsIntent: DocsIntent;
  enabledCount: number;
  attention: SkillsAttention | null;
  commitError: string | null;
  saving: boolean;
  retrying: boolean;
  /** Navigation is blocked (a save, retry or rescan is running). */
  navDisabled: boolean;
  docsDisabled: boolean;
  onToggleDocs: () => void;
  onBack: () => void;
  onLaunch: () => void;
  onRetry: () => void;
  onOpenWorkspace: () => void;
}) {
  const on = docsIntent === 'yes';
  return (
    <>
      <StepHead title={copy.title} subtitle={copy.subtitle} />
      <div className="ob-sk-grid">
        <button
          type="button"
          className="ob-sk-card"
          data-onboarding-toggle="true"
          aria-pressed={on}
          disabled={docsDisabled}
          onClick={onToggleDocs}
        >
          <span className="ob-sk-tile" aria-hidden="true">
            /
          </span>
          <div className="ob-sk-meta">
            <div className="ob-sk-title">
              <strong>{copy.docsName}</strong>
              <span className="ob-pill-rec">{onboardingCopy.experience.recommended}</span>
            </div>
            <div className="ob-sk-desc">
              {copy.docsDescPrefix}
              <code>{copy.docsDescCode}</code>
              {copy.docsDescSuffix}
            </div>
          </div>
          <span className="ob-sk-check" aria-hidden="true">
            {on ? '[x]' : '[ ]'}
          </span>
        </button>
        {attention ? null : <div className="ob-sk-more">{copy.moreSoon}</div>}
      </div>

      {attention ? <ReconciliationPanel attention={attention} /> : null}

      {commitError ? <InlineError className="ob-commit-error">{commitError}</InlineError> : null}

      {attention ? (
        <StepFooter whisper={results.hint}>
          {docsResultRetryable(attention.result) ? (
            <button type="button" className="ob-ghost" disabled={navDisabled} onClick={onRetry}>
              {retrying ? results.retrying : results.retry}
            </button>
          ) : null}
          <button type="button" className="ob-cta" disabled={navDisabled} onClick={onOpenWorkspace}>
            {results.continue}
          </button>
        </StepFooter>
      ) : (
        <StepFooter whisper={copy.whisper}>
          <BackButton disabled={navDisabled} onClick={onBack} />
          <button
            type="button"
            className="ob-cta"
            disabled={navDisabled || enabledCount === 0}
            onClick={onLaunch}
          >
            {saving ? copy.saving : copy.launch}
          </button>
        </StepFooter>
      )}
    </>
  );
}

function ReconciliationPanel({ attention }: { attention: SkillsAttention }) {
  const { result } = attention;
  return (
    <section className="ob-results" data-outcome={result.outcome} aria-live="polite">
      <div className="ob-results-head">
        <strong>{result.outcome === 'failed' ? results.failedTitle : results.partialTitle}</strong>
        <span>{results.body}</span>
      </div>
      {attention.superseded ? <p className="ob-results-superseded">{results.superseded}</p> : null}
      <ul className="ob-results-rows">
        {result.results.map((row) => (
          <li key={row.harness} className="ob-results-row">
            <span className="ob-results-glyph" aria-hidden="true">
              <ToolGlyph tool={row.harness} />
            </span>
            <span className="ob-results-name">{harnessLabel(row.harness)}</span>
            <span className="ob-results-stamp" data-action={row.action}>
              {docsResultCopy.action[row.action]}
            </span>
            {row.reason ? (
              <span className="ob-results-reason">{docsResultCopy.reason[row.reason]}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
