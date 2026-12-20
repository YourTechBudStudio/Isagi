// THROWAWAY MOCK — onboarding journey for issue #110. Presentation only: no runtime calls, no
// production component changes. Mounted at /__mock/onboarding in Vite dev only (see App.tsx).
// Component structure here is deliberately ad hoc; it is not a proposal for the real one.
import { AnimatePresence, motion } from 'motion/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { editorProvisioningCopy, startupCopy } from '../../../copy/index.js';
import { applyDocumentTheme, readDocumentTheme } from '../../../lib/appearance/theme.js';
import { EASE_EXPO } from '../../../lib/motion.js';
import { type Experience, ExperienceStep, type Theme } from './ExperienceStep.js';
import { HarnessesStep } from './HarnessesStep.js';
import logoMark from './logo-mark.png';
import { FIXTURE_LABEL, type Fixture, type Roster, useRoster } from './roster.js';
import {
  type ExitStyle,
  LAUNCH_LABEL,
  type LaunchResult,
  type Skills,
  useSkills,
} from './skills.js';
import { DoneCard, SkillsStep } from './SkillsStep.js';

import './mock.css';

type Ending = 'ready' | 'provisioning';
type Step = 1 | 2 | 3;

type Beat =
  | 'electron'
  | 'connecting'
  | 'scanning'
  | 'step1'
  | 'step2'
  | 'step3'
  | 'launching'
  | 'ready_card'
  | 'exit_setup'
  | 'provisioning'
  | 'opening'
  | 'workspace';

interface BeatSpec {
  readonly label: string;
  readonly layout: 'loading' | 'setup';
  readonly fill: number;
  readonly live: boolean;
  readonly status?: string;
  readonly whisper?: string;
  readonly step?: Step;
  readonly exiting?: boolean;
  /** Auto-advance after this many ms (scaled by speed); undefined waits on the user. */
  readonly holdMs?: number;
}

const BEATS: Record<Beat, BeatSpec> = {
  electron: {
    label: 'Electron loader (loader.html)',
    layout: 'loading',
    fill: 17,
    live: true,
    status: 'Starting the runtime…',
    whisper: startupCopy.connecting.aside,
    holdMs: 1100,
  },
  connecting: {
    label: 'Web: connecting',
    layout: 'loading',
    fill: 17,
    live: true,
    status: startupCopy.connecting.status,
    whisper: startupCopy.connecting.aside,
    holdMs: 800,
  },
  scanning: {
    label: 'Web: environment pending',
    layout: 'loading',
    fill: 42,
    live: true,
    status: startupCopy.environmentPending.status,
    whisper: startupCopy.environmentPending.aside,
    holdMs: 1200,
  },
  step1: { label: 'Step 1 · Experience', layout: 'setup', fill: 56, live: false, step: 1 },
  step2: { label: 'Step 2 · Harnesses', layout: 'setup', fill: 68, live: false, step: 2 },
  step3: { label: 'Step 3 · Skills', layout: 'setup', fill: 80, live: false, step: 3 },
  launching: {
    label: 'Launch clicked (saving)',
    layout: 'setup',
    fill: 80,
    live: true,
    step: 3,
    holdMs: 900,
  },
  ready_card: {
    label: "Room's ready (spec card)",
    layout: 'setup',
    fill: 100,
    live: false,
    step: 3,
    holdMs: 1500,
  },
  exit_setup: {
    label: 'Exit: fill → 100, fade to workspace',
    layout: 'setup',
    fill: 100,
    live: false,
    step: 3,
    exiting: true,
    holdMs: 1100,
  },
  provisioning: {
    label: 'Code Server still downloading',
    layout: 'loading',
    fill: 88,
    live: true,
    status: editorProvisioningCopy.status.downloading,
    holdMs: 1800,
  },
  opening: {
    label: 'Opening (fade to workspace)',
    layout: 'loading',
    fill: 100,
    live: false,
    status: startupCopy.opening.status,
    exiting: true,
    holdMs: 1100,
  },
  workspace: { label: 'Workspace', layout: 'loading', fill: 100, live: false, exiting: true },
};

const SEQUENCE: Record<Ending, readonly Beat[]> = {
  ready: [
    'electron',
    'connecting',
    'scanning',
    'step1',
    'step2',
    'step3',
    'launching',
    'exit_setup',
    'workspace',
  ],
  provisioning: [
    'electron',
    'connecting',
    'scanning',
    'step1',
    'step2',
    'step3',
    'launching',
    'provisioning',
    'opening',
    'workspace',
  ],
};

const STEP_BEAT: Record<Step, Beat> = { 1: 'step1', 2: 'step2', 3: 'step3' };
/** How long each setup step holds during "Play full journey". */
const JOURNEY_STEP_MS = 1800;

function sequenceFor(ending: Ending, exitStyle: ExitStyle): readonly Beat[] {
  const base = SEQUENCE[ending];
  if (exitStyle === 'fade') return base;
  const at = base.indexOf('launching') + 1;
  return [...base.slice(0, at), 'ready_card', ...base.slice(at)];
}

function nextBeat(beat: Beat, ending: Ending, exitStyle: ExitStyle): Beat | undefined {
  const sequence = sequenceFor(ending, exitStyle);
  const index = sequence.indexOf(beat);
  return index >= 0 ? sequence[index + 1] : undefined;
}

export function OnboardingMock() {
  const [beat, setBeat] = useState<Beat>('electron');
  const [ending, setEnding] = useState<Ending>('ready');
  const [journey, setJourney] = useState(false);
  const [auto, setAuto] = useState(true);
  const [slow, setSlow] = useState(false);
  const [frame, setFrame] = useState<'full' | 'small'>('full');
  const [reduced, setReduced] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [theme, setTheme] = useState<Theme>(
    () => readDocumentTheme(document.documentElement) ?? 'light',
  );
  const [experience, setExperience] = useState<Experience>('gui');
  const k = slow ? 4 : 1;
  const spec = BEATS[beat];
  const roster = useRoster(k);
  const skills = useSkills(k);
  const sequence = sequenceFor(ending, skills.exitStyle);
  const afterLaunch = nextBeat('launching', ending, skills.exitStyle) ?? 'workspace';

  // Editing any draft field clears a failed-save or reconciliation state (program design §4.5).
  const { clear: clearSkills, resolveLaunch } = skills;
  const firstDraft = useRef(true);
  useEffect(() => {
    if (firstDraft.current) {
      firstDraft.current = false;
      return;
    }
    clearSkills();
  }, [roster.enabled, experience, clearSkills]);

  useEffect(() => applyDocumentTheme(theme), [theme]);

  // Auto-advance the beats that don't wait on the user (and the steps, during a full journey).
  useEffect(() => {
    // The save always resolves; everything else waits when auto-advance is off.
    if (!auto && beat !== 'launching') return;
    const hold = spec.holdMs ?? (journey && spec.step !== undefined ? JOURNEY_STEP_MS : undefined);
    const next = nextBeat(beat, ending, skills.exitStyle);
    if (hold === undefined || next === undefined) return;
    const timer = setTimeout(() => {
      // The save "returns": boot on, or stay on Step 3 with the result.
      if (beat === 'launching' && !resolveLaunch([...roster.enabled])) setBeat('step3');
      else setBeat(next);
    }, hold * k);
    return () => clearTimeout(timer);
  }, [auto, beat, ending, journey, k, spec, skills.exitStyle, resolveLaunch, roster.enabled]);

  useEffect(() => {
    if (beat === 'workspace') setJourney(false);
  }, [beat]);

  const replay = (fullJourney: boolean) => {
    skills.reset();
    setJourney(fullJourney);
    setBeat('electron');
  };

  return (
    <>
      <div className="om-backdrop" />
      <div
        className="om-frame"
        data-frame={frame}
        data-reduced={reduced}
        data-docked={!collapsed}
        style={{ ['--om-k' as string]: k }}
      >
        {spec.exiting ? <WorkspacePlaceholder /> : null}
        {beat === 'workspace' ? null : (
          <Stage
            spec={spec}
            k={k}
            theme={theme}
            experience={experience}
            roster={roster}
            skills={skills}
            onTheme={setTheme}
            onExperience={setExperience}
            onStep={(step) => setBeat(STEP_BEAT[step])}
            onLaunch={() => {
              skills.clear();
              setBeat('launching');
            }}
            onOpenWorkspace={() => {
              skills.reset();
              setBeat(afterLaunch);
            }}
          />
        )}
      </div>

      <aside className="om-controls" data-collapsed={collapsed}>
        <h2>
          <span>Onboarding mock · #110</span>
          <button type="button" className="om-chip" onClick={() => setCollapsed((c) => !c)}>
            {collapsed ? 'show' : 'hide'}
          </button>
        </h2>
        {collapsed ? null : (
          <>
            <div className="om-controls-group">
              <button type="button" className="om-chip" onClick={() => replay(false)}>
                ↺ Replay boot
              </button>
              <button type="button" className="om-chip" onClick={() => replay(true)}>
                ▶ Play full journey
              </button>
            </div>
            <div className="om-controls-group">
              <span className="om-controls-label">After Launch</span>
              <Chip pressed={ending === 'ready'} onClick={() => setEnding('ready')}>
                workspace ready
              </Chip>
              <Chip pressed={ending === 'provisioning'} onClick={() => setEnding('provisioning')}>
                Code Server downloading
              </Chip>
            </div>
            <div className="om-beats">
              <span className="om-controls-label">Beats (click to jump)</span>
              {sequence.map((b) => (
                <button
                  key={b}
                  type="button"
                  className="om-beat"
                  aria-current={b === beat ? 'step' : undefined}
                  onClick={() => {
                    setJourney(false);
                    setBeat(b);
                  }}
                >
                  {BEATS[b].label}
                </button>
              ))}
            </div>
            <div className="om-controls-group">
              <span className="om-controls-label">Screen 2 · roster</span>
              {(Object.keys(FIXTURE_LABEL) as Fixture[]).map((f) => (
                <Chip key={f} pressed={roster.fixture === f} onClick={() => roster.setFixture(f)}>
                  {FIXTURE_LABEL[f]}
                </Chip>
              ))}
              <span className="om-controls-label">Screen 2 · next Rescan</span>
              <Chip
                pressed={roster.outcome === 'finds_pi'}
                onClick={() => roster.setOutcome('finds_pi')}
              >
                finds Pi
              </Chip>
              <Chip
                pressed={roster.outcome === 'up_to_date'}
                onClick={() => roster.setOutcome('up_to_date')}
              >
                up to date
              </Chip>
              <Chip pressed={roster.outcome === 'fails'} onClick={() => roster.setOutcome('fails')}>
                fails
              </Chip>
            </div>
            <div className="om-controls-group">
              <span className="om-controls-label">Screen 3 · Launch</span>
              {(Object.keys(LAUNCH_LABEL) as LaunchResult[]).map((r) => (
                <Chip
                  key={r}
                  pressed={skills.launchResult === r}
                  onClick={() => skills.setLaunchResult(r)}
                >
                  {LAUNCH_LABEL[r]}
                </Chip>
              ))}
              <span className="om-controls-label">Screen 3 · Retry</span>
              <Chip
                pressed={skills.retryResult === 'ok'}
                onClick={() => skills.setRetryResult('ok')}
              >
                succeeds
              </Chip>
              <Chip
                pressed={skills.retryResult === 'still_failing'}
                onClick={() => skills.setRetryResult('still_failing')}
              >
                still fails
              </Chip>
              <span className="om-controls-label">Exit after Launch</span>
              <Chip
                pressed={skills.exitStyle === 'fade'}
                onClick={() => skills.setExitStyle('fade')}
              >
                fade from Step 3
              </Chip>
              <Chip
                pressed={skills.exitStyle === 'card'}
                onClick={() => skills.setExitStyle('card')}
              >
                {'"Room\'s ready" card'}
              </Chip>
            </div>
            <div className="om-controls-group">
              <Chip pressed={auto} onClick={() => setAuto((a) => !a)}>
                auto-advance
              </Chip>
              <Chip pressed={slow} onClick={() => setSlow((s) => !s)}>
                slow-mo ×4
              </Chip>
              <Chip pressed={reduced} onClick={() => setReduced((r) => !r)}>
                reduced motion
              </Chip>
            </div>
            <div className="om-controls-group">
              <Chip pressed={theme === 'light'} onClick={() => setTheme('light')}>
                light
              </Chip>
              <Chip pressed={theme === 'dark'} onClick={() => setTheme('dark')}>
                dark
              </Chip>
              <Chip pressed={frame === 'full'} onClick={() => setFrame('full')}>
                full window
              </Chip>
              <Chip pressed={frame === 'small'} onClick={() => setFrame('small')}>
                900×600
              </Chip>
            </div>
          </>
        )}
      </aside>
    </>
  );
}

function Chip({
  pressed,
  onClick,
  children,
}: {
  pressed: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className="om-chip" aria-pressed={pressed} onClick={onClick}>
      {children}
    </button>
  );
}

function Stage({
  spec,
  k,
  theme,
  experience,
  roster,
  skills,
  onTheme,
  onExperience,
  onStep,
  onLaunch,
  onOpenWorkspace,
}: {
  spec: BeatSpec;
  k: number;
  theme: Theme;
  experience: Experience;
  roster: Roster;
  skills: Skills;
  onTheme: (theme: Theme) => void;
  onExperience: (experience: Experience) => void;
  onStep: (step: Step) => void;
  onLaunch: () => void;
  onOpenWorkspace: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // The body waits for the header glide on first entry; step-to-step swaps crossfade at once.
  const wasSetup = useRef(spec.layout === 'setup');
  const bodyDelay = spec.layout === 'setup' && !wasSetup.current ? 0.3 * k : 0;
  useEffect(() => {
    wasSetup.current = spec.layout === 'setup';
    if (spec.layout !== 'setup') scrollRef.current?.scrollTo({ top: 0 });
  }, [spec.layout]);

  const busy = spec.live || spec.exiting === true;
  // A running Rescan blocks navigation (tabs, Continue, Enter) but leaves the cards usable.
  const navBusy = busy || roster.rescan.scanning || skills.retrying;
  const live = spec.live || skills.retrying;
  const attention = skills.attention;
  const showDone =
    spec.label.startsWith("Room's ready") ||
    (spec.exiting === true && spec.layout === 'setup' && skills.exitStyle === 'card');
  const step = spec.step;
  const enabledCount = roster.enabledCount;

  // Step keys from the program design: ← / → pick the experience on Step 1, Enter advances.
  useEffect(() => {
    if (spec.layout !== 'setup' || navBusy || step === undefined) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (step === 1 && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        if (target?.closest('[data-theme-switch], .om-tabs')) return;
        event.preventDefault();
        onExperience(event.key === 'ArrowLeft' ? 'gui' : 'terminal');
      }
      if (step === 2 && !event.shiftKey && /^[1-9]$/.test(event.key)) {
        const entry = roster.entries[Number(event.key) - 1];
        if (!entry) return;
        event.preventDefault();
        roster.toggle(entry.harness);
      }
      if (step === 3 && event.key === ' ' && attention === null) {
        if (target?.closest('button, a')) return;
        event.preventDefault();
        skills.toggleDocs();
      }
      if (event.key === 'Enter') {
        if (step === 3 && attention !== null) return;
        if (target?.closest('button:not([data-onboarding-toggle]), a')) return;
        event.preventDefault();
        if (step >= 2 && enabledCount === 0) return;
        if (step === 3) onLaunch();
        else onStep((step + 1) as Step);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    attention,
    enabledCount,
    navBusy,
    onExperience,
    onLaunch,
    onStep,
    roster,
    skills,
    spec.layout,
    step,
  ]);

  return (
    <div
      className="om-stage canvas-atmosphere"
      data-layout={spec.layout}
      data-exiting={spec.exiting === true}
      data-experience={experience}
    >
      <div className="om-scroll" ref={scrollRef}>
        <div className="om-col">
          <div className="om-head">
            <span aria-hidden="true" className="om-spacer om-spacer-l" />
            <div className="om-mark">
              {/* The compass mark from the app logo, keyed out of its tile (logo-mark.png). */}
              <img className="om-logo" src={logoMark} alt="" />
              <span>Isagi</span>
            </div>
            <span aria-hidden="true" className="om-spacer" />
            <nav
              className="om-tabs"
              aria-label="Onboarding steps"
              aria-hidden={spec.layout !== 'setup'}
            >
              <StepTab
                n={1}
                label={`01 Experience · ${experience === 'gui' ? 'Chat UI' : 'TUI'}`}
                current={step}
                busy={navBusy}
                onStep={onStep}
              />
              <span>·</span>
              <StepTab
                n={2}
                label={`02 Harnesses · ${enabledCount}`}
                current={step}
                busy={navBusy}
                onStep={onStep}
              />
              <span>·</span>
              <StepTab
                n={3}
                label={`03 Skills · ${skills.docs ? 1 : 0}`}
                current={step}
                busy={navBusy || enabledCount === 0}
                onStep={onStep}
              />
            </nav>
          </div>

          <div className="om-track">
            <div className="om-fill" style={{ width: `${spec.fill}%` }}>
              {live ? (
                <>
                  <span aria-hidden="true" className="om-ray-clip">
                    <span className="om-ray" />
                  </span>
                  <span aria-hidden="true" className="om-tip" />
                </>
              ) : null}
            </div>
          </div>

          <div className="om-status">
            <AnimatePresence mode="wait" initial={false}>
              {spec.status ? (
                <motion.p
                  key={spec.status}
                  style={{ margin: 0 }}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.19 * k, ease: EASE_EXPO }}
                >
                  {spec.status}
                </motion.p>
              ) : null}
            </AnimatePresence>
          </div>

          <AnimatePresence mode="wait" initial={false}>
            {spec.layout === 'setup' && step !== undefined ? (
              <motion.div
                key={showDone ? 'done' : `step-${step}`}
                className="om-body"
                initial={{ opacity: 0, y: 8 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: { duration: 0.32 * k, ease: EASE_EXPO, delay: bodyDelay },
                }}
                exit={{ opacity: 0, y: -6, transition: { duration: 0.19 * k, ease: EASE_EXPO } }}
                inert={busy}
              >
                {step === 1 ? (
                  <ExperienceStep
                    theme={theme}
                    experience={experience}
                    fromBoot={bodyDelay > 0}
                    k={k}
                    onTheme={onTheme}
                    onExperience={onExperience}
                  />
                ) : null}
                {step === 2 && !showDone ? (
                  <HarnessesStep roster={roster} experience={experience} />
                ) : null}
                {step === 3 && !showDone ? <SkillsStep skills={skills} /> : null}
                {showDone ? (
                  <DoneCard count={enabledCount} experience={experience} docs={skills.docs} />
                ) : (
                  <StepBody
                    step={step}
                    saving={spec.live}
                    navBusy={navBusy}
                    enabledCount={enabledCount}
                    experience={experience}
                    onStep={onStep}
                    onLaunch={onLaunch}
                    skills={skills}
                    onOpenWorkspace={onOpenWorkspace}
                  />
                )}
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>
      </div>

      {spec.whisper ? <p className="om-whisper">{spec.whisper}</p> : null}
    </div>
  );
}

function StepTab({
  n,
  label,
  current,
  busy,
  onStep,
}: {
  n: Step;
  label: string;
  current: Step | undefined;
  busy: boolean;
  onStep: (step: Step) => void;
}) {
  const state =
    current === undefined ? 'todo' : n === current ? 'current' : n < current ? 'done' : 'todo';
  return (
    <button
      type="button"
      className="om-tab"
      data-state={state}
      aria-current={state === 'current' ? 'step' : undefined}
      disabled={busy}
      tabIndex={current === undefined ? -1 : 0}
      onClick={() => onStep(n)}
    >
      {label}
    </button>
  );
}

const STEP_CONTENT: Record<
  Step,
  { title: string; subtitle: ReactNode; height: number; note: string; whisper: string }
> = {
  1: {
    title: 'Pick your workspace.',
    subtitle: (
      <>
        Flip any pane anytime — or override per harness in <code>config.yaml</code>.
      </>
    ),
    height: 452,
    note: 'Screen 1 body — theme switch, spring curtain compare, choice cards (next slice)',
    whisper: 'Drag divider or press ← / → · Enter to continue',
  },
  2: {
    title: "Who's in the room?",
    subtitle: "Detected on your machine — wired directly over each harness's SDK.",
    height: 236,
    note: 'Screen 2 body — harness cards + ↻ Rescan (later slice)',
    whisper: '1–5 toggle · Enter to continue',
  },
  3: {
    title: 'Teach them Isagi.',
    subtitle: 'Installed globally for your enabled harnesses.',
    height: 132,
    note: 'Screen 3 body — isagi-docs card (later slice)',
    whisper: 'Space toggle · Enter to launch',
  },
};

function StepBody({
  step,
  saving,
  navBusy,
  enabledCount,
  experience,
  onStep,
  onLaunch,
  skills,
  onOpenWorkspace,
}: {
  step: Step;
  saving: boolean;
  navBusy: boolean;
  enabledCount: number;
  experience: Experience;
  onStep: (step: Step) => void;
  onLaunch: () => void;
  skills: Skills;
  onOpenWorkspace: () => void;
}) {
  const content = STEP_CONTENT[step];
  const attention = skills.attention;
  const retryable = attention?.rows.some((row) => row.action === 'failed') ?? false;
  return (
    <>
      <div className="om-foot">
        <span className="om-foot-whisper" data-empty={step === 2 && enabledCount === 0}>
          {step === 2 && enabledCount === 0
            ? 'Pick at least one harness to continue.'
            : step === 3 && attention
              ? 'Retry, or open the workspace and fix it later.'
              : content.whisper}
        </span>
        <div style={{ display: 'flex', gap: 8 }}>
          {step > 1 ? (
            <button type="button" className="om-ghost" onClick={() => onStep((step - 1) as Step)}>
              ← Back
            </button>
          ) : null}
          {step === 1 ? (
            <button type="button" className="om-cta" onClick={() => onStep(2)}>
              {experience === 'gui' ? 'Continue with Chat UI →' : 'Continue with Native TUI →'}
            </button>
          ) : null}
          {step === 2 ? (
            <button
              type="button"
              className="om-cta"
              disabled={navBusy || enabledCount === 0}
              onClick={() => onStep(3)}
            >
              Continue ({enabledCount} selected) →
            </button>
          ) : null}
          {step === 3 && attention ? (
            <>
              {retryable ? (
                <button
                  type="button"
                  className="om-ghost"
                  disabled={skills.retrying}
                  onClick={() => skills.retry(onOpenWorkspace)}
                >
                  {skills.retrying ? 'Retrying…' : 'Retry'}
                </button>
              ) : null}
              <button
                type="button"
                className="om-cta"
                disabled={skills.retrying}
                onClick={onOpenWorkspace}
              >
                Open workspace →
              </button>
            </>
          ) : null}
          {step === 3 && !attention ? (
            <button
              type="button"
              className="om-cta"
              disabled={saving || enabledCount === 0}
              onClick={onLaunch}
            >
              {saving ? 'Launching…' : 'Launch Isagi →'}
            </button>
          ) : null}
        </div>
      </div>
    </>
  );
}

function WorkspacePlaceholder() {
  return (
    <div className="om-workspace canvas-atmosphere" aria-hidden="true">
      <div className="om-ws-rail">
        <div className="om-ws-row" style={{ width: '42%' }} />
        <div className="om-ws-row" style={{ width: '78%', marginTop: 12 }} />
        <div className="om-ws-row" style={{ width: '64%' }} />
        <div className="om-ws-row" style={{ width: '71%' }} />
      </div>
      <div className="om-ws-main">WorkspacePage (placeholder)</div>
    </div>
  );
}
