// THROWAWAY MOCK — Screen 2 (`02 Harnesses`) for issue #110. Presentation only.
import { ToolGlyph } from '../../../components/ToolIcons.js';
import type { Experience } from './ExperienceStep.js';
import { AVAILABILITY, HARNESS_NAME, type Roster } from './roster.js';

import './screen2.css';

export function HarnessesStep({ roster, experience }: { roster: Roster; experience: Experience }) {
  const { rescan } = roster;
  return (
    <>
      <div className="om-s2-head">
        <div className="om-title">
          <h1>Who&apos;s in the room?</h1>
          <p>
            {experience === 'gui'
              ? "Detected on your machine — wired directly over each harness's SDK."
              : 'Detected on your machine — launched in their native terminal UI.'}
          </p>
        </div>
        <button
          type="button"
          className="om-rescan"
          data-scanning={rescan.scanning}
          disabled={rescan.scanning}
          onClick={roster.runRescan}
          title="Re-scan this machine for newly installed harnesses"
        >
          <span key={rescan.spin} className="om-rescan-ic" data-spin={rescan.spin > 0}>
            ↻
          </span>
          <span>{rescan.scanning ? 'Scanning…' : (rescan.flash ?? 'Rescan')}</span>
        </button>
      </div>
      {rescan.error ? (
        <p className="om-rescan-error" role="alert">
          {rescan.error}
        </p>
      ) : null}
      <div className="om-h-grid">
        {roster.entries.map((entry, index) => {
          const on = roster.enabled.has(entry.harness);
          const availability = AVAILABILITY[entry.availability];
          return (
            <button
              key={entry.harness}
              type="button"
              className="om-h-card"
              data-onboarding-toggle="true"
              data-available={entry.availability === 'available'}
              aria-pressed={on}
              onClick={() => roster.toggle(entry.harness)}
            >
              <div className="om-h-top">
                <span className="om-h-tile" aria-hidden="true">
                  <span className="om-h-glyph">
                    <ToolGlyph tool={entry.harness} />
                  </span>
                </span>
                <div style={{ minWidth: 0 }}>
                  <div className="om-h-name">{HARNESS_NAME[entry.harness]}</div>
                  {entry.protocolLabel ? (
                    <span className="om-h-proto">{entry.protocolLabel}</span>
                  ) : (
                    <span className="om-h-proto" data-terminal-only="true">
                      terminal only
                    </span>
                  )}
                </div>
                <span className="om-h-check" aria-hidden="true">
                  {on ? '[x]' : '[ ]'}
                </span>
              </div>
              <div className="om-h-foot">
                <span className="om-h-det" data-tone={availability.tone}>
                  {availability.tone === 'quiet' ? '○' : '●'} {availability.text}
                </span>
                <span className="om-h-kbd">{index + 1}</span>
              </div>
            </button>
          );
        })}
      </div>
    </>
  );
}
