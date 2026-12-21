import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

import type { AppearanceTheme, HarnessInterface } from '@isagi/shared/contracts';

import { onboardingCopy } from '../../copy/index.js';
import { StepFooter, StepHead } from './OnboardingChrome.js';

const copy = onboardingCopy.experience;

/** Where the curtain rests for each experience: mostly Chat UI, or mostly the terminal. */
const SPLIT: Record<HarnessInterface, number> = { gui: 76, terminal: 24 };
/** The curtain's opening glide on first arrival waits for the step body to land. */
const CURTAIN_INTRO_MS = 620;

/**
 * Screen 1: the theme switch (a live, local preview; nothing is saved before Launch) and the
 * experience choice — a draggable before/after curtain plus two choice cards, which with ← / →
 * are the accessible controls. The curtain handle is pointer-only.
 */
export function OnboardingExperienceStep({
  theme,
  experience,
  fromBoot,
  navDisabled,
  onTheme,
  onExperience,
  onContinue,
}: {
  theme: AppearanceTheme;
  experience: HarnessInterface;
  /** First arrival straight from the boot morph: the curtain opens from 50%. */
  fromBoot: boolean;
  navDisabled: boolean;
  onTheme: (theme: AppearanceTheme) => void;
  onExperience: (experience: HarnessInterface) => void;
  onContinue: () => void;
}) {
  return (
    <>
      <StepHead
        title={copy.title}
        subtitle={
          <>
            {copy.subtitlePrefix}
            <code>{copy.subtitleCode}</code>
            {copy.subtitleSuffix}
          </>
        }
        aside={<SkySwitch theme={theme} onTheme={onTheme} />}
      />
      <SpringCurtainCompare
        experience={experience}
        fromBoot={fromBoot}
        onExperience={onExperience}
      />
      <div className="ob-choices">
        <button
          type="button"
          className="ob-choice"
          data-onboarding-toggle="true"
          aria-pressed={experience === 'gui'}
          onClick={() => onExperience('gui')}
        >
          <div>
            <strong>{copy.chatTitle}</strong>
            <span className="ob-choice-sub">{copy.chatSubtitle}</span>
          </div>
          <span className="ob-pill-rec">{copy.recommended}</span>
        </button>
        <button
          type="button"
          className="ob-choice"
          data-onboarding-toggle="true"
          aria-pressed={experience === 'terminal'}
          onClick={() => onExperience('terminal')}
        >
          <div>
            <strong>{copy.tuiTitle}</strong>
            <span className="ob-choice-sub">{copy.tuiSubtitle}</span>
          </div>
        </button>
      </div>
      <div className="ob-factory-note">
        <span className="ob-factory-glyph" aria-hidden="true">
          ◈
        </span>
        <span>
          {copy.factoryNotePrefix}
          <strong>{copy.factoryNoteEmphasis}</strong>
          {copy.factoryNoteSuffix}
        </span>
      </div>
      <StepFooter whisper={copy.whisper}>
        <button type="button" className="ob-cta" disabled={navDisabled} onClick={onContinue}>
          {experience === 'gui' ? copy.continueChat : copy.continueTui}
        </button>
      </StepFooter>
    </>
  );
}

/**
 * The celestial Light/Dark switch. Two pressed-state buttons over a sliding thumb whose orb morphs
 * between sun and crescent moon. The arrival flourish plays only after the user flips it — never
 * on mount — and stays inside the thumb.
 */
function SkySwitch({
  theme,
  onTheme,
}: {
  theme: AppearanceTheme;
  onTheme: (theme: AppearanceTheme) => void;
}) {
  const maskId = useId();
  const [flipped, setFlipped] = useState(false);
  const pick = (next: AppearanceTheme) => {
    if (next !== theme) setFlipped(true);
    onTheme(next);
  };
  return (
    <div
      className="ob-sky"
      role="group"
      aria-label={copy.themeGroupLabel}
      data-theme-switch="true"
      data-animate={flipped}
    >
      <svg className="ob-sky-clouds" viewBox="0 0 80 36" fill="currentColor" aria-hidden="true">
        <path
          d="M14 27h24a6 6 0 0 0 1-11.9A8.5 8.5 0 0 0 22.8 13 6.5 6.5 0 0 0 14 27Z"
          opacity="0.65"
        />
        <path
          d="M46 21h15a4 4 0 0 0 .5-7.9A5.5 5.5 0 0 0 51 11.5 4.2 4.2 0 0 0 46 21Z"
          opacity="0.45"
        />
      </svg>
      <svg className="ob-sky-stars" viewBox="0 0 80 36" fill="currentColor" aria-hidden="true">
        <path
          className="ob-star"
          d="M22 8l1.1 2.9L26 12l-2.9 1.1L22 16l-1.1-2.9L18 12l2.9-1.1Z"
          opacity="0.9"
        />
        <path
          className="ob-star"
          style={{ animationDelay: '180ms' }}
          d="M56 18l.9 2.1L59 21l-2.1.9L56 24l-.9-2.1L53 21l2.1-.9Z"
          fill="var(--color-violet)"
          opacity="0.85"
        />
        <circle
          className="ob-star"
          style={{ animationDelay: '90ms' }}
          cx="40"
          cy="10"
          r="1.2"
          fill="var(--color-cyan)"
          opacity="0.8"
        />
        <circle
          className="ob-star"
          style={{ animationDelay: '260ms' }}
          cx="65"
          cy="10"
          r="1"
          opacity="0.65"
        />
        <circle
          className="ob-star"
          style={{ animationDelay: '340ms' }}
          cx="32"
          cy="25"
          r="1.1"
          opacity="0.55"
        />
      </svg>
      <span className="ob-sky-thumb" aria-hidden="true">
        <Spark name="a" />
        <Spark name="b" />
        <svg className="ob-orb" viewBox="0 0 24 24">
          <defs>
            <mask id={maskId}>
              <rect x="0" y="0" width="24" height="24" fill="white" />
              <circle className="ob-orb-cut" cx="16.5" cy="7.5" r="6.8" fill="black" />
            </mask>
          </defs>
          <circle className="ob-orb-core" cx="12" cy="12" r="5" mask={`url(#${maskId})`} />
          <g className="ob-orb-rays" strokeWidth="2" strokeLinecap="round">
            <line x1="12" y1="2.2" x2="12" y2="4.4" />
            <line x1="12" y1="19.6" x2="12" y2="21.8" />
            <line x1="2.2" y1="12" x2="4.4" y2="12" />
            <line x1="19.6" y1="12" x2="21.8" y2="12" />
            <line x1="5.1" y1="5.1" x2="6.6" y2="6.6" />
            <line x1="17.4" y1="17.4" x2="18.9" y2="18.9" />
            <line x1="18.9" y1="5.1" x2="17.4" y2="6.6" />
            <line x1="6.6" y1="17.4" x2="5.1" y2="18.9" />
          </g>
        </svg>
      </span>
      <button
        type="button"
        className="ob-sky-opt"
        aria-pressed={theme === 'light'}
        onClick={() => pick('light')}
      >
        {copy.light}
      </button>
      <button
        type="button"
        className="ob-sky-opt"
        aria-pressed={theme === 'dark'}
        onClick={() => pick('dark')}
      >
        {copy.dark}
      </button>
    </div>
  );
}

function Spark({ name }: { name: 'a' | 'b' }) {
  return (
    <span className="ob-spark" data-spark={name}>
      <svg viewBox="0 0 10 10">
        <path d="M5 0l1.1 3.9L10 5 6.1 6.1 5 10 3.9 6.1 0 5l3.9-1.1Z" fill="currentColor" />
      </svg>
    </span>
  );
}

/**
 * The before/after comparison: Native TUI underneath, Isagi Chat UI clipped on top. Dragging the
 * handle tracks 1:1 and dropping it past halfway picks that side; clicking either side picks it.
 * Both previews are decorative.
 */
function SpringCurtainCompare({
  experience,
  fromBoot,
  onExperience,
}: {
  experience: HarnessInterface;
  fromBoot: boolean;
  onExperience: (experience: HarnessInterface) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [dragSplit, setDragSplit] = useState<number | null>(null);
  const [intro, setIntro] = useState(fromBoot);

  useEffect(() => {
    if (!intro) return;
    const timer = setTimeout(() => setIntro(false), CURTAIN_INTRO_MS);
    return () => clearTimeout(timer);
  }, [intro]);

  const split = dragSplit ?? (intro ? 50 : SPLIT[experience]);

  const pctAt = (clientX: number) => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return 50;
    return ((clientX - rect.left) / rect.width) * 100;
  };

  const onHandleDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setIntro(false);
    setDragSplit(split);
  };
  const onHandleMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragSplit === null) return;
    setDragSplit(Math.max(10, Math.min(90, pctAt(event.clientX))));
  };
  const onHandleUp = () => {
    if (dragSplit === null) return;
    const final = dragSplit;
    setDragSplit(null);
    onExperience(final >= 50 ? 'gui' : 'terminal');
  };

  return (
    <div
      ref={wrapRef}
      className="ob-curtain"
      data-dragging={dragSplit !== null}
      style={{ ['--split' as string]: `${split}%` }}
      onClick={(event) => {
        setIntro(false);
        onExperience(pctAt(event.clientX) <= split ? 'gui' : 'terminal');
      }}
    >
      <NativeTuiPreview />
      <ChatUiPreview />
      <div
        className="ob-c-handle"
        aria-hidden="true"
        onPointerDown={onHandleDown}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
        onPointerCancel={onHandleUp}
        onClick={(event) => event.stopPropagation()}
      >
        <span className="ob-c-knob">⇄</span>
      </div>
    </div>
  );
}

// The two previews are illustrations, not product prose: their text is sample
// session content, so it stays here with the markup rather than in `copy/`.

function NativeTuiPreview() {
  return (
    <div className="ob-c-layer" aria-hidden="true">
      <div className="ob-c-head">
        <span className="ob-c-dot" data-ok="true" />
        <span>claude · tty0</span>
        <span className="ob-c-head-end">Native TUI</span>
      </div>
      <div className="ob-tui">
        <div className="ob-tui-box">
          ╭─ claude-code v2.1 ─────────────────────────────────────────────╮
        </div>
        <div className="ob-tui-prompt">
          <span className="ob-accent">❯</span> Wire zero-restart Fluidcast handoff{' '}
          <span className="ob-subtle">[Image #1]</span>
        </div>
        <div className="ob-tui-ok">
          ✓ Read(apps/runtime/src/environment/agent-sessions/service.ts)
        </div>
        <div className="ob-tui-ok">
          ✓ Edit(apps/runtime/src/environment/agent-sessions/interaction.ts +18 −6)
        </div>
        <div className="ob-tui-ok">✓ Write(handoff-plan.md)</div>
        <div className="ob-tui-dim"> Attention state synced · workflows &amp; factories ready.</div>
        <div className="ob-tui-rule">
          <span className="ob-accent">❯</span>
          <span className="ob-tui-cur" />
          <span className="ob-tui-rule-end">native terminal · attention states</span>
        </div>
      </div>
    </div>
  );
}

function ChatUiPreview() {
  return (
    <div className="ob-c-layer ob-c-top" aria-hidden="true">
      <div className="ob-c-head">
        <span className="ob-c-dot" />
        <span>claude · isagi/chat-ui</span>
        <span className="ob-c-head-end ob-accent">Isagi Chat UI</span>
      </div>
      <div className="ob-chat">
        <div className="ob-chat-main">
          <div className="ob-chat-band">
            <div className="ob-chat-band-line">
              <span className="ob-chat-caret">❯</span>
              <span>Wire zero-restart Fluidcast handoff</span>
            </div>
            <span className="ob-chat-img">
              <span className="ob-chat-thumb" /> screenshot.png
            </span>
          </div>
          <div className="ob-chat-odo">
            <span className="ob-working">⏺</span>
            <span>Explored</span>
            <span className="ob-odo-win">
              <span className="ob-odo-strip">
                <span>2</span>
                <span>4</span>
                <span>5</span>
              </span>
            </span>
            <span>· Writes</span>
            <span className="ob-odo-win" data-quiet="true">
              2
            </span>
          </div>
          <div className="ob-chat-prose">
            Reused the live SDK worker in <code>service.ts</code> and wrote the summary to{' '}
            <span className="ob-art-link">handoff-plan.md</span>.
          </div>
          <div className="ob-chat-deck">
            <div className="ob-chat-deck-in">
              <span>
                <span className="ob-accent">❯</span> Nudge mid-flight, or ⌘ to queue…
              </span>
              <span className="ob-cyan">↳</span>
            </div>
            <div className="ob-chat-deck-foot">
              <span className="ob-c-pill">Opus 4.6 · High ▾</span>
              <span className="ob-c-pill" data-voice="true">
                Fluidcast ready
              </span>
              <span className="ob-c-head-end ob-accent">24% ○</span>
            </div>
          </div>
        </div>
        <div className="ob-chat-side">
          <div className="ob-chat-side-head">
            handoff-plan.md <span>Artifact</span>
          </div>
          <div className="ob-chat-side-md">
            <strong>Controller Handoff</strong>
            <span>
              Zero-restart <code>chat ↔ voice</code> with clickable artifacts and pasted images.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
