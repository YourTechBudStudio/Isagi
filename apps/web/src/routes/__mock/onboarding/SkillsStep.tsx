// THROWAWAY MOCK — Screen 3 (`03 Skills`) for issue #110. Presentation only.
import { ToolGlyph } from '../../../components/ToolIcons.js';
import type { Experience } from './ExperienceStep.js';
import { HARNESS_NAME } from './roster.js';
import { ACTION_TEXT, type Skills } from './skills.js';

import './screen3.css';

export function SkillsStep({ skills }: { skills: Skills }) {
  const { attention } = skills;
  return (
    <>
      <div className="om-title">
        <h1>Teach them Isagi.</h1>
        <p>Installed globally for your enabled harnesses.</p>
      </div>
      <div className="om-sk-grid">
        <button
          type="button"
          className="om-sk-card"
          data-onboarding-toggle="true"
          aria-pressed={skills.docs}
          onClick={skills.toggleDocs}
        >
          <span className="om-sk-tile" aria-hidden="true">
            /
          </span>
          <div className="om-sk-meta">
            <div className="om-sk-title">
              <strong>isagi-docs</strong>
              <span className="om-pill-rec">Recommended</span>
            </div>
            <div className="om-sk-desc">
              Operate worktrees, panes, workflows &amp; factories via the <code>isagi</code> CLI.
            </div>
          </div>
          <span className="om-sk-check" aria-hidden="true">
            {skills.docs ? '[x]' : '[ ]'}
          </span>
        </button>
        {attention ? null : (
          <div className="om-sk-more">More built-in &amp; community skills coming soon.</div>
        )}
      </div>

      {attention ? (
        <section className="om-results" data-outcome={attention.outcome} aria-live="polite">
          <div className="om-results-head">
            <strong>
              {attention.outcome === 'failed'
                ? "Setup couldn't finish."
                : 'Setup finished with issues.'}
            </strong>
            <span>What happened for each agent:</span>
          </div>
          {attention.superseded ? (
            <p className="om-results-superseded">
              Your configuration changed while this was saving — showing the current result.
            </p>
          ) : null}
          <ul className="om-results-rows">
            {attention.rows.map((row) => (
              <li key={row.harness} className="om-results-row">
                <span className="om-results-glyph" aria-hidden="true">
                  <ToolGlyph tool={row.harness} />
                </span>
                <span className="om-results-name">{HARNESS_NAME[row.harness]}</span>
                <span className="om-results-stamp" data-action={row.action}>
                  {ACTION_TEXT[row.action]}
                </span>
                {row.reason ? <span className="om-results-reason">{row.reason}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {skills.commitError ? (
        <p className="om-commit-error" role="alert">
          {skills.commitError}
        </p>
      ) : null}
    </>
  );
}

/** The spec's "Room's ready." completion card, shown only in the `card` exit variant. */
export function DoneCard({
  count,
  experience,
  docs,
}: {
  count: number;
  experience: Experience;
  docs: boolean;
}) {
  return (
    <div className="om-done">
      <span className="om-done-dot" aria-hidden="true">
        ✓
      </span>
      <h2>Room&apos;s ready.</h2>
      <p>
        Wired {count} harness{count === 1 ? '' : 'es'} in{' '}
        {experience === 'gui' ? 'Chat UI' : 'Native TUI'} mode{docs ? ' with isagi-docs' : ''}.
        Opening your workspace…
      </p>
    </div>
  );
}
