import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { useEffect, useRef, type ReactNode } from 'react';

import type { HarnessInterface } from '@isagi/shared/contracts';

import { Button } from '../../components/Button.js';
import { startupCopy } from '../../copy/index.js';
import { isTransientToolState } from '../../lib/control-plane/launchability.js';
import { canQuit, requestQuit } from '../../lib/desktop-bridge.js';
import { surfaceTransition, uiTransition } from '../../lib/motion.js';
import { ToolProvisioningNotice, type ToolProvisioningStep } from './ToolProvisioningNotice.js';

// The startup gate is one continuous boot surface, not a family of screens: the
// mark, a progress track, and one line of status share a single column, and state
// changes morph that column in place. It has three layouts on one DOM tree:
// `loading` (centered, matching the desktop loader), `setup` (the onboarding steps
// beneath a top-anchored header) and `centered` (a blocker's detail under a compact
// mark). The track is a determinate boot narrative — fill *position* says which
// boot beat we're in (reach the runtime → probe the environment → first-run setup
// → open), fill *color* says how it's going: blue→violet running, amber blocked on
// the user, red only for the runtime itself being gone. Geometry and the morph live
// in `onboarding.css`.

/** Where a sign-in attempt stands; `SignInForm` owns it and the surface reads the track from it. */
export type SignInPhase = 'idle' | 'checking' | 'failed' | 'error' | 'signed_in';

export type BootView =
  | { kind: 'connecting' }
  | { kind: 'environment_pending' }
  | { kind: 'opening' }
  | { kind: 'runtime_unreachable'; error: string; retrying: boolean; onRetry: () => void }
  | { kind: 'config_invalid'; diagnostic: string | null }
  // First-run setup, the third boot beat. The owner (StartupBootStage) supplies the
  // step tabs for the header, the step body, the fill (56/68/80 per step, 100 while
  // exiting), `live` (a save, retry or rescan is running), the experience (scoped to
  // this surface as `data-experience`) and `stepKey`, so step bodies crossfade
  // beneath a header that does not move. Setup carries its keyboard hint in each
  // step's footer, not at the bottom of the screen.
  | {
      kind: 'setup';
      progress: number;
      live: boolean;
      experience: HarnessInterface;
      headerSlot: ReactNode;
      stepKey: string;
      children: ReactNode;
    }
  // The runtime wants credentials. The owner (SignInForm) holds the form state and supplies the
  // prompt card; the phase drives the track.
  | { kind: 'sign_in'; phase: SignInPhase; children: ReactNode }
  // The sign-in lapsed while the workbench was open: a blocker that waits on the user.
  | { kind: 'session_expired'; onSignIn: () => void }
  // The last boot beat: runtime tools must be on disk before the workspace opens.
  | {
      kind: 'tools_provisioning';
      steps: readonly ToolProvisioningStep[];
    };

type BootKind = BootView['kind'];
type TrackTone = 'running' | 'blocked' | 'error';

export type BootLayoutMode = 'loading' | 'setup' | 'centered';

// Fill percent per boot beat, strictly increasing through a first run: reach the
// runtime (17), probe the environment (42), the three setup steps (56 → 68 → 80,
// supplied by the owner), provisioning (88), open (100). A blocker freezes the
// fill at the beat that failed, so the track shows where boot stopped.
// Already-onboarded launches never render the setup beat — the fill runs from 42
// straight on. `connecting` matches the desktop loader's own fill.
const FILL: Record<Exclude<BootKind, 'setup'>, number> = {
  connecting: 17,
  environment_pending: 42,
  opening: 100,
  runtime_unreachable: 25,
  config_invalid: 50,
  // After setup, before opening: the track shows where boot actually is.
  tools_provisioning: 88,
  // Both sit at the first beat: the runtime answered, but will not talk to this page yet.
  sign_in: 25,
  session_expired: 25,
};

// Blockers: they compact the mark and unfold detail below the track.
const CENTERED_KINDS: readonly BootKind[] = [
  'runtime_unreachable',
  'config_invalid',
  'sign_in',
  'session_expired',
];

// The diagnostic-bearing blocker states get a wider column so multi-line
// diagnostics have room to read. Other blockers keep the calm narrow column.
const WIDE_KINDS: readonly BootKind[] = ['runtime_unreachable', 'config_invalid'];

function hasFailedStep(steps: readonly ToolProvisioningStep[]): boolean {
  return steps.some((step) => step.state.status === 'failed');
}

function hasLiveStep(steps: readonly ToolProvisioningStep[]): boolean {
  return steps.some((step) => isTransientToolState(step.state) || step.retrying);
}

// Provisioning is the one kind whose layout depends on its steps rather than
// only on its kind: a single transient tool stays the calm loading status line,
// while any failure or multi-tool list unfolds in the centered column.
function bootLayout(view: BootView): BootLayoutMode {
  if (view.kind === 'setup') return 'setup';
  const centered =
    view.kind === 'tools_provisioning'
      ? view.steps.length > 1 || hasFailedStep(view.steps)
      : CENTERED_KINDS.includes(view.kind);
  return centered ? 'centered' : 'loading';
}

function fillPercent(view: BootView): number {
  return view.kind === 'setup' ? view.progress : FILL[view.kind];
}

function needsWideColumn(view: BootView): boolean {
  return view.kind === 'tools_provisioning'
    ? hasFailedStep(view.steps)
    : WIDE_KINDS.includes(view.kind);
}

// The sign-in card is a terminal session: slightly wider than the calm column so the prompts and
// the inline submit fit on one line each, nowhere near the diagnostic width.
function columnWidth(view: BootView): string {
  if (needsWideColumn(view)) return 'max-w-2xl';
  return view.kind === 'sign_in' ? 'max-w-110' : 'max-w-100';
}

function trackTone(view: BootView): { tone: TrackTone; live: boolean } {
  switch (view.kind) {
    case 'connecting':
    case 'environment_pending':
      return { tone: 'running', live: true };
    case 'opening':
      return { tone: 'running', live: false };
    // Setup waits on the user: the track holds completely still until a save or
    // retry is actually running.
    case 'setup':
      return { tone: 'running', live: view.live };
    case 'runtime_unreachable':
      return view.retrying ? { tone: 'running', live: true } : { tone: 'error', live: false };
    case 'config_invalid':
      return { tone: 'blocked', live: false };
    // Signing in is not a failure, so never amber: live while a check runs or the page reloads,
    // red only when the runtime itself could not be reached.
    case 'sign_in':
      if (view.phase === 'error') return { tone: 'error', live: false };
      return { tone: 'running', live: view.phase === 'checking' || view.phase === 'signed_in' };
    // Waits on the user, like the other blockers.
    case 'session_expired':
      return { tone: 'blocked', live: false };
    // The track stays running and live while any tool is moving or retrying;
    // it turns red only when nothing is moving and at least one tool failed.
    case 'tools_provisioning':
      if (hasLiveStep(view.steps)) return { tone: 'running', live: true };
      return hasFailedStep(view.steps)
        ? { tone: 'error', live: false }
        : { tone: 'running', live: true };
  }
}

function statusText(view: BootView): string | null {
  if (view.kind === 'connecting') return startupCopy.connecting.status;
  if (view.kind === 'environment_pending') return startupCopy.environmentPending.status;
  if (view.kind === 'opening') return startupCopy.opening.status;
  if (view.kind === 'tools_provisioning' && view.steps.length === 1) {
    const [only] = view.steps;
    return only && only.state.status !== 'failed' ? only.statusText : null;
  }
  return null;
}

function whisperText(view: BootView): string | null {
  if (view.kind === 'connecting') return startupCopy.connecting.aside;
  if (view.kind === 'environment_pending') return startupCopy.environmentPending.aside;
  if (view.kind === 'sign_in') return startupCopy.signIn.whisper;
  return null;
}

// The compass mark sits directly on the canvas beside the wordmark: 44px while
// loading, 26px once compact. Decorative, so it is painted from `onboarding.css`
// (`assets/logo-mark.png`, the file the desktop loader shows too).
function BootMark() {
  return (
    <div className="boot-mark">
      <span aria-hidden="true" className="boot-logo" />
      <span>Isagi</span>
    </div>
  );
}

const TRACK_BG: Record<TrackTone, string> = {
  running: 'bg-line/16',
  blocked: 'bg-amber/10',
  error: 'bg-error/10',
};

const FILL_BG: Record<TrackTone, string> = {
  running: 'bg-linear-to-r from-blue to-violet',
  blocked: 'bg-amber/60',
  error: 'bg-error/55',
};

// Width and spacing per layout live in `onboarding.css`; tone and fill stay here.
function BootTrack({ percent, tone, live }: { percent: number; tone: TrackTone; live: boolean }) {
  return (
    <div className={`boot-track relative h-0.75 rounded-full ${TRACK_BG[tone]}`}>
      <div
        className={`boot-fill absolute inset-y-0 left-0 rounded-full ${FILL_BG[tone]}`}
        style={{ width: `${percent}%` }}
      >
        {live ? (
          <>
            {/* A light ray sweeping the filled length, so a long-lived phase
                still reads as alive while the fill holds position. Clipped to
                the fill; the tip below overflows it on purpose. */}
            <span aria-hidden="true" className="absolute inset-0 overflow-hidden rounded-full">
              <span className="absolute inset-y-0 left-0 w-1/2 animate-ray bg-linear-to-r from-transparent via-white/45 to-transparent motion-reduce:animate-none" />
            </span>
            {/* The live tip — a soft violet glow breathing at the leading edge
                while a check runs. Calm ambient motion, never a spinner. */}
            <span
              aria-hidden="true"
              className="absolute top-1/2 -right-2 size-4.5 -translate-y-1/2 animate-breathe rounded-full bg-radial from-violet/55 to-transparent to-70% motion-reduce:animate-none"
            />
          </>
        ) : null}
      </div>
    </div>
  );
}

function BootStatus({ text }: { text: string | null }) {
  return (
    // Fixed height so status swaps crossfade in place without nudging the column;
    // it folds to nothing once detail unfolds.
    <div className="boot-status">
      <AnimatePresence mode="wait" initial={false}>
        {text ? (
          <motion.p
            key={text}
            className="font-mono text-[12px] text-fg-subtle"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={uiTransition}
          >
            {text}
          </motion.p>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

export function BootTitle({ children }: { children: ReactNode }) {
  return (
    <h1 className="mt-5.5 font-display text-[20px] font-semibold tracking-tight text-fg">
      {children}
    </h1>
  );
}

export function BootBody({ children }: { children: ReactNode }) {
  return <p className="mt-2 max-w-[52ch] text-[13px] leading-[1.55] text-fg-muted">{children}</p>;
}

function DiagnosticChip({
  tone = 'error',
  children,
}: {
  tone?: 'error' | 'muted';
  children: ReactNode;
}) {
  const styles =
    tone === 'error'
      ? 'border-error/24 bg-error/8 text-error'
      : 'border-line/40 bg-tint/4 text-fg-muted';
  return (
    <p
      data-slot="diagnostic-chip"
      className={`mt-3.5 max-w-[72ch] overflow-x-auto rounded-sm border px-3 py-2 text-left font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap ${styles}`}
    >
      {children}
    </p>
  );
}

function BootActions({ children }: { children: ReactNode }) {
  return <div className="mt-5 flex gap-2.5">{children}</div>;
}

function BootDetail({ view }: { view: BootView }) {
  if (view.kind === 'setup' || view.kind === 'sign_in') {
    return <>{view.children}</>;
  }
  if (view.kind === 'session_expired') {
    return (
      <>
        <BootTitle>{startupCopy.sessionExpired.title}</BootTitle>
        <BootBody>{startupCopy.sessionExpired.body}</BootBody>
        <BootActions>
          <Button variant="primary" size="sm" onClick={view.onSignIn}>
            {startupCopy.sessionExpired.signIn}
          </Button>
        </BootActions>
      </>
    );
  }
  if (view.kind === 'config_invalid') {
    return (
      <>
        <BootTitle>{startupCopy.configInvalid.title}</BootTitle>
        <BootBody>{startupCopy.configInvalid.body}</BootBody>
        {view.diagnostic ? (
          <DiagnosticChip tone="muted">
            {startupCopy.configInvalid.diagnosticLabel} · {view.diagnostic}
          </DiagnosticChip>
        ) : null}
        {canQuit() ? (
          <BootActions>
            <Button variant="secondary" size="sm" onClick={requestQuit}>
              {startupCopy.configInvalid.quit}
            </Button>
          </BootActions>
        ) : null}
      </>
    );
  }
  if (view.kind === 'tools_provisioning') {
    const showHeading = view.steps.length > 1;
    return (
      <div
        className={
          showHeading
            ? 'mt-4 flex w-full flex-col items-center gap-6'
            : 'flex flex-col items-center'
        }
      >
        {view.steps.map((step) => (
          <ToolProvisioningNotice key={step.id} step={step} showHeading={showHeading} />
        ))}
      </div>
    );
  }
  if (view.kind === 'runtime_unreachable') {
    return (
      <>
        <BootTitle>{startupCopy.runtimeUnreachable.title}</BootTitle>
        <BootBody>{startupCopy.runtimeUnreachable.body}</BootBody>
        <DiagnosticChip>{view.error}</DiagnosticChip>
        <BootActions>
          <Button variant="primary" size="sm" disabled={view.retrying} onClick={view.onRetry}>
            {view.retrying
              ? startupCopy.runtimeUnreachable.retrying
              : startupCopy.runtimeUnreachable.retry}
          </Button>
        </BootActions>
      </>
    );
  }
  return null;
}

/**
 * The one boot surface. Render it persistently and swap `view` — the mark
 * glides and compacts, the track advances or freezes, and detail unfolds, all in
 * place. The mark, the header row and the track keep one tree position in every
 * layout; wrapping them per layout would remount them and break the morph.
 */
export function BootSurface({ view }: { view: BootView }) {
  const layout = bootLayout(view);
  const { tone, live } = trackTone(view);
  const status = statusText(view);
  const whisper = whisperText(view);
  const detailKey = view.kind === 'setup' ? `setup-${view.stepKey}` : view.kind;
  // On first arrival from the loader the step body waits for the header to glide
  // into place; step-to-step swaps crossfade at once.
  const previousLayout = useRef(layout);
  const enteringSetup = layout === 'setup' && previousLayout.current !== 'setup';
  useEffect(() => {
    previousLayout.current = layout;
  }, [layout]);

  return (
    // Honor prefers-reduced-motion for the boot-detail/track/status transforms —
    // Framer defaults to ignoring it, so the detail unfold would otherwise still
    // translate. Scoped to BootSurface so the startup stage's exit motion, which
    // wraps this, is deliberately left alone.
    <MotionConfig reducedMotion="user">
      <div
        className="boot-stage canvas-atmosphere"
        data-boot-layout={layout}
        data-experience={view.kind === 'setup' ? view.experience : undefined}
      >
        <div className="boot-scroll">
          <div className={`boot-col ${layout === 'centered' ? columnWidth(view) : ''}`}>
            <div className="boot-head-row">
              <span aria-hidden="true" className="boot-head-spacer" data-side="left" />
              <BootMark />
              <span aria-hidden="true" className="boot-head-spacer" />
              {view.kind === 'setup' ? (
                <div className="boot-head-tabs">{view.headerSlot}</div>
              ) : null}
            </div>
            <BootTrack percent={fillPercent(view)} tone={tone} live={live} />
            <BootStatus text={layout === 'loading' ? status : null} />
            <AnimatePresence mode="wait" initial={false}>
              {layout === 'loading' ? null : (
                <motion.div
                  key={detailKey}
                  // Setup and the sign-in card span the column; every other detail centres at its own width.
                  className={
                    view.kind === 'setup'
                      ? 'flex w-full flex-col'
                      : view.kind === 'sign_in'
                        ? 'flex w-full flex-col items-center'
                        : 'flex flex-col items-center'
                  }
                  initial={{ opacity: 0, y: 8 }}
                  animate={{
                    opacity: 1,
                    y: 0,
                    transition: { ...surfaceTransition, delay: enteringSetup ? 0.3 : 0 },
                  }}
                  exit={{ opacity: 0, y: -6, transition: uiTransition }}
                >
                  <BootDetail view={view} />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
        <AnimatePresence mode="wait" initial={false}>
          {whisper ? (
            <motion.p
              key={whisper}
              className="absolute right-0 bottom-5 left-0 text-center font-mono text-[11.5px] text-fg-subtle"
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.55 }}
              exit={{ opacity: 0 }}
              transition={uiTransition}
            >
              {whisper}
            </motion.p>
          ) : null}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}
