import type {
  AgentHarness,
  HarnessControlPlaneEntry,
  HarnessInterface,
} from '@isagi/shared/contracts';

import { ToolGlyph } from '../../components/ToolIcons.js';
import { onboardingCopy } from '../../copy/index.js';
import type { HarnessAvailability } from '../../lib/control-plane/policy-form.js';
import { harnessLabel } from '../../lib/harness-labels.js';
import { BackButton, InlineError, StepFooter, StepHead } from './OnboardingChrome.js';

const copy = onboardingCopy.harnesses;

type AvailabilityTone = 'ok' | 'warn' | 'quiet';

const AVAILABILITY_TONE: Record<HarnessAvailability, AvailabilityTone> = {
  available: 'ok',
  missing: 'quiet',
  incompatible: 'warn',
  probe_failed: 'warn',
  unavailable: 'quiet',
  pending: 'quiet',
};

export interface RescanView {
  readonly scanning: boolean;
  /** The transient result on the button after a scan (`Found Pi`, `Up to date`). */
  readonly label: string | null;
  readonly error: string | null;
}

/**
 * Screen 2: one card per harness in roster order. Every card toggles whatever its availability, and
 * a selected unavailable harness still counts; Continue needs at least one. Under Chat UI a card
 * shows the harness's SDK protocol, or `terminal only` where it has none.
 */
export function OnboardingHarnessesStep({
  harnesses,
  enabled,
  experience,
  enabledCount,
  rescan,
  navDisabled,
  cardsDisabled,
  onToggle,
  onRescan,
  onBack,
  onContinue,
}: {
  harnesses: readonly HarnessControlPlaneEntry[];
  enabled: Readonly<Record<AgentHarness, boolean>>;
  experience: HarnessInterface;
  enabledCount: number;
  rescan: RescanView;
  /** Navigation is blocked (a save, retry or rescan is running). */
  navDisabled: boolean;
  /** Cards are blocked (a save or retry is running); a rescan leaves them usable. */
  cardsDisabled: boolean;
  onToggle: (harness: AgentHarness) => void;
  onRescan: () => void;
  onBack: () => void;
  onContinue: () => void;
}) {
  const empty = enabledCount === 0;
  return (
    <>
      <StepHead
        title={copy.title}
        subtitle={experience === 'gui' ? copy.subtitleChat : copy.subtitleTui}
        aside={
          <button
            type="button"
            className="ob-rescan"
            data-scanning={rescan.scanning}
            disabled={navDisabled}
            onClick={onRescan}
            title={copy.rescanTitle}
          >
            <span className="ob-rescan-ic" aria-hidden="true">
              ↻
            </span>
            <span>{rescan.scanning ? copy.rescanning : (rescan.label ?? copy.rescan)}</span>
          </button>
        }
      />
      {rescan.error ? <InlineError className="ob-rescan-error">{rescan.error}</InlineError> : null}
      <div className="ob-h-grid">
        {harnesses.map((entry, index) => (
          <HarnessCard
            key={entry.harness}
            entry={entry}
            on={enabled[entry.harness]}
            shortcut={index < 9 ? String(index + 1) : null}
            disabled={cardsDisabled}
            onToggle={() => onToggle(entry.harness)}
          />
        ))}
      </div>
      <StepFooter
        whisper={empty ? copy.emptyHint : copy.whisper(harnesses.length)}
        tone={empty ? 'warn' : 'quiet'}
      >
        <BackButton disabled={navDisabled} onClick={onBack} />
        <button
          type="button"
          className="ob-cta"
          disabled={navDisabled || empty}
          onClick={onContinue}
        >
          {copy.continue(enabledCount)}
        </button>
      </StepFooter>
    </>
  );
}

function HarnessCard({
  entry,
  on,
  shortcut,
  disabled,
  onToggle,
}: {
  entry: HarnessControlPlaneEntry;
  on: boolean;
  shortcut: string | null;
  disabled: boolean;
  onToggle: () => void;
}) {
  const tone = AVAILABILITY_TONE[entry.availability];
  return (
    <button
      type="button"
      className="ob-h-card"
      data-onboarding-toggle="true"
      data-available={entry.availability === 'available'}
      aria-pressed={on}
      disabled={disabled}
      onClick={onToggle}
    >
      <div className="ob-h-top">
        <span className="ob-h-tile" aria-hidden="true">
          <span className="ob-h-glyph">
            <ToolGlyph tool={entry.harness} />
          </span>
        </span>
        <div className="min-w-0">
          <div className="ob-h-name">{harnessLabel(entry.harness)}</div>
          <ProtocolChip chatUi={entry.chatUi} />
        </div>
        <span className="ob-h-check" aria-hidden="true">
          {on ? '[x]' : '[ ]'}
        </span>
      </div>
      <div className="ob-h-foot">
        <span className="ob-h-det" data-tone={tone}>
          <span aria-hidden="true">{tone === 'quiet' ? '○' : '●'}</span>{' '}
          {copy.availability[entry.availability]}
        </span>
        {shortcut ? (
          <span className="ob-h-kbd" aria-hidden="true">
            {shortcut}
          </span>
        ) : null}
      </div>
    </button>
  );
}

function ProtocolChip({ chatUi }: { chatUi: HarnessControlPlaneEntry['chatUi'] }) {
  if (!chatUi.supported) {
    return (
      <span className="ob-h-proto" data-terminal-only="true">
        {copy.terminalOnly}
      </span>
    );
  }
  return chatUi.protocolLabel ? <span className="ob-h-proto">{chatUi.protocolLabel}</span> : null;
}
