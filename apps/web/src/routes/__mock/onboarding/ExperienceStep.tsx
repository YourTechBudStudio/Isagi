// THROWAWAY MOCK — Screen 1 (`01 Experience`) for issue #110. Presentation only.
import { useEffect, useId, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import './screen1.css';

export type Experience = 'gui' | 'terminal';
export type Theme = 'light' | 'dark';

const SPLIT: Record<Experience, number> = { gui: 76, terminal: 24 };

export function ExperienceStep({
  theme,
  experience,
  fromBoot,
  k,
  onTheme,
  onExperience,
}: {
  theme: Theme;
  experience: Experience;
  /** First entry straight from the boot morph: the curtain opens from 50% once the body lands. */
  fromBoot: boolean;
  k: number;
  onTheme: (theme: Theme) => void;
  onExperience: (experience: Experience) => void;
}) {
  return (
    <>
      <div className="om-s1-head">
        <div className="om-title">
          <h1>Pick your workspace.</h1>
          <p>
            Flip any pane anytime — or override per harness in <code>config.yaml</code>.
          </p>
        </div>
        <SkySwitch theme={theme} onTheme={onTheme} />
      </div>
      <Curtain experience={experience} fromBoot={fromBoot} k={k} onExperience={onExperience} />
      <div className="om-choices">
        <button
          type="button"
          className="om-choice"
          data-onboarding-toggle="true"
          aria-pressed={experience === 'gui'}
          onClick={() => onExperience('gui')}
        >
          <div>
            <strong>Isagi Chat UI</strong>
            <span className="om-choice-sub">Unified experience · Integrated artifacts</span>
          </div>
          <span className="om-pill-rec">Recommended</span>
        </button>
        <button
          type="button"
          className="om-choice"
          data-onboarding-toggle="true"
          aria-pressed={experience === 'terminal'}
          onClick={() => onExperience('terminal')}
        >
          <div>
            <strong>Native TUI</strong>
            <span className="om-choice-sub">
              Native terminal · Attention states &amp; workflows
            </span>
          </div>
        </button>
      </div>
      <div className="om-factory-note">
        <span style={{ color: 'var(--color-violet)' }}>◈</span>
        <span>
          Don&apos;t worry — your <strong>workflows &amp; agent factories</strong> run just fine in
          either.
        </span>
      </div>
    </>
  );
}

function SkySwitch({ theme, onTheme }: { theme: Theme; onTheme: (theme: Theme) => void }) {
  const maskId = useId();
  // The arrival flourish plays only after the user has flipped the switch once.
  const [animate, setAnimate] = useState(false);
  const pick = (next: Theme) => {
    setAnimate(true);
    onTheme(next);
  };
  return (
    <div
      className="om-sky"
      role="group"
      aria-label="Color theme"
      data-theme-switch="true"
      data-animate={animate}
    >
      <svg className="om-sky-clouds" viewBox="0 0 80 36" fill="currentColor" aria-hidden="true">
        <path
          d="M14 27h24a6 6 0 0 0 1-11.9A8.5 8.5 0 0 0 22.8 13 6.5 6.5 0 0 0 14 27Z"
          opacity="0.65"
        />
        <path
          d="M46 21h15a4 4 0 0 0 .5-7.9A5.5 5.5 0 0 0 51 11.5 4.2 4.2 0 0 0 46 21Z"
          opacity="0.45"
        />
      </svg>
      <svg className="om-sky-stars" viewBox="0 0 80 36" fill="currentColor" aria-hidden="true">
        <path
          className="om-star"
          d="M22 8l1.1 2.9L26 12l-2.9 1.1L22 16l-1.1-2.9L18 12l2.9-1.1Z"
          opacity="0.9"
        />
        <path
          className="om-star"
          style={{ animationDelay: 'calc(180ms * var(--om-k))' }}
          d="M56 18l.9 2.1L59 21l-2.1.9L56 24l-.9-2.1L53 21l2.1-.9Z"
          fill="var(--color-violet)"
          opacity="0.85"
        />
        <circle
          className="om-star"
          style={{ animationDelay: 'calc(90ms * var(--om-k))' }}
          cx="40"
          cy="10"
          r="1.2"
          fill="var(--color-cyan)"
          opacity="0.8"
        />
        <circle
          className="om-star"
          style={{ animationDelay: 'calc(260ms * var(--om-k))' }}
          cx="65"
          cy="10"
          r="1"
          opacity="0.65"
        />
        <circle
          className="om-star"
          style={{ animationDelay: 'calc(340ms * var(--om-k))' }}
          cx="32"
          cy="25"
          r="1.1"
          opacity="0.55"
        />
      </svg>
      <span className="om-sky-thumb" aria-hidden="true">
        <span className="om-spark" data-spark="a">
          <svg viewBox="0 0 10 10">
            <path d="M5 0l1.1 3.9L10 5 6.1 6.1 5 10 3.9 6.1 0 5l3.9-1.1Z" fill="currentColor" />
          </svg>
        </span>
        <span className="om-spark" data-spark="b">
          <svg viewBox="0 0 10 10">
            <path d="M5 0l1.1 3.9L10 5 6.1 6.1 5 10 3.9 6.1 0 5l3.9-1.1Z" fill="currentColor" />
          </svg>
        </span>
        <svg className="om-orb" viewBox="0 0 24 24">
          <defs>
            <mask id={maskId}>
              <rect x="0" y="0" width="24" height="24" fill="white" />
              <circle className="om-orb-cut" cx="16.5" cy="7.5" r="6.8" fill="black" />
            </mask>
          </defs>
          <circle className="om-orb-core" cx="12" cy="12" r="5" mask={`url(#${maskId})`} />
          <g className="om-orb-rays" strokeWidth="2" strokeLinecap="round">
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
        className="om-sky-opt"
        aria-pressed={theme === 'light'}
        onClick={() => pick('light')}
      >
        Light
      </button>
      <button
        type="button"
        className="om-sky-opt"
        aria-pressed={theme === 'dark'}
        onClick={() => pick('dark')}
      >
        Dark
      </button>
    </div>
  );
}

function Curtain({
  experience,
  fromBoot,
  k,
  onExperience,
}: {
  experience: Experience;
  fromBoot: boolean;
  k: number;
  onExperience: (experience: Experience) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [dragSplit, setDragSplit] = useState<number | null>(null);
  const [intro, setIntro] = useState(fromBoot);

  useEffect(() => {
    if (!intro) return;
    const timer = setTimeout(() => setIntro(false), 620 * k);
    return () => clearTimeout(timer);
  }, [intro, k]);

  const split = dragSplit ?? (intro ? 50 : SPLIT[experience]);

  const pctAt = (clientX: number) => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return 50;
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
      className="om-curtain"
      data-dragging={dragSplit !== null}
      style={{ ['--split' as string]: `${split}%` }}
      onClick={(event) => {
        setIntro(false);
        onExperience(pctAt(event.clientX) <= split ? 'gui' : 'terminal');
      }}
    >
      {/* Base layer: Native TUI */}
      <div className="om-c-layer" aria-hidden="true">
        <div className="om-c-head">
          <span className="om-c-dot" data-ok="true" />
          <span>claude · tty0</span>
          <span style={{ marginLeft: 'auto' }}>Native TUI</span>
        </div>
        <div className="om-tui">
          <div className="om-tui-box">
            ╭─ claude-code v2.1 ─────────────────────────────────────────────╮
          </div>
          <div style={{ color: 'var(--color-fg)' }}>
            <span style={{ color: 'var(--color-blue)' }}>❯</span> Wire zero-restart Fluidcast
            handoff <span style={{ color: 'var(--color-fg-subtle)' }}>[Image #1]</span>
          </div>
          <div className="om-tui-ok">
            ✓ Read(apps/runtime/src/environment/agent-sessions/service.ts)
          </div>
          <div className="om-tui-ok">
            ✓ Edit(apps/runtime/src/environment/agent-sessions/interaction.ts +18 −6)
          </div>
          <div className="om-tui-ok">✓ Write(handoff-plan.md)</div>
          <div className="om-tui-dim">
            {' '}
            Attention state synced · workflows &amp; factories ready.
          </div>
          <div className="om-tui-rule">
            <span style={{ color: 'var(--color-blue)' }}>❯</span>
            <span className="om-tui-cur" />
            <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--color-fg-subtle)' }}>
              native terminal · attention states
            </span>
          </div>
        </div>
      </div>

      {/* Clipped top layer: Isagi Chat UI */}
      <div className="om-c-layer om-c-top" aria-hidden="true">
        <div className="om-c-head">
          <span className="om-c-dot" />
          <span>claude · isagi/chat-ui</span>
          <span style={{ marginLeft: 'auto', color: 'var(--color-blue)' }}>Isagi Chat UI</span>
        </div>
        <div className="om-chat">
          <div className="om-chat-main">
            <div className="om-chat-band">
              <div className="om-chat-band-line">
                <span
                  style={{
                    fontFamily: 'var(--font-mono)',
                    color: 'var(--color-blue)',
                    fontSize: 12,
                  }}
                >
                  ❯
                </span>
                <span>Wire zero-restart Fluidcast handoff</span>
              </div>
              <span className="om-chat-img">
                <span className="om-chat-thumb" /> screenshot.png
              </span>
            </div>
            <div className="om-chat-odo">
              <span style={{ color: 'var(--color-working)' }}>⏺</span>
              <span>Explored</span>
              <span className="om-odo-win">
                <span className="om-odo-strip">
                  <span>2</span>
                  <span>4</span>
                  <span>5</span>
                </span>
              </span>
              <span>· Writes</span>
              <span className="om-odo-win" data-quiet="true">
                2
              </span>
            </div>
            <div className="om-chat-prose">
              Reused the live SDK worker in <code>service.ts</code> and wrote the summary to{' '}
              <span className="om-art-link">handoff-plan.md</span>.
            </div>
            <div className="om-chat-deck">
              <div className="om-chat-deck-in">
                <span>
                  <span style={{ color: 'var(--color-blue)' }}>❯</span> Nudge mid-flight, or ⌘ to
                  queue…
                </span>
                <span style={{ color: 'var(--color-cyan)' }}>↳</span>
              </div>
              <div className="om-chat-deck-foot">
                <span className="om-c-pill">Opus 4.6 · High ▾</span>
                <span className="om-c-pill" data-voice="true">
                  Fluidcast ready
                </span>
                <span style={{ marginLeft: 'auto', color: 'var(--color-blue)' }}>24% ○</span>
              </div>
            </div>
          </div>
          <div className="om-chat-side">
            <div className="om-chat-side-head">
              handoff-plan.md <span>Artifact</span>
            </div>
            <div className="om-chat-side-md">
              <strong>Controller Handoff</strong>
              <span>
                Zero-restart <code>chat ↔ voice</code> with clickable artifacts and pasted images.
              </span>
            </div>
          </div>
        </div>
      </div>

      <div
        className="om-c-handle"
        aria-hidden="true"
        onPointerDown={onHandleDown}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
        onPointerCancel={onHandleUp}
        onClick={(event) => event.stopPropagation()}
      >
        <span className="om-c-knob">⇄</span>
      </div>
    </div>
  );
}
