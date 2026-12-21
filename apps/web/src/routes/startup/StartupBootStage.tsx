import { Effect } from 'effect';
import { motion } from 'motion/react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import {
  appearanceSettingsDefaults,
  type AgentHarness,
  type AppearanceTheme,
  type ControlPlaneSnapshot,
  type HarnessInterface,
} from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { onboardingCopy } from '../../copy/index.js';
import { applyDocumentTheme, readDocumentTheme } from '../../lib/appearance/theme.js';
import {
  availabilityMap,
  buildOnboardingPatchInput,
  countEnabledHarnesses,
  mergeRescanSnapshot,
  onboardingDraft,
  setDocsIntent,
  setEnabled,
  setExperience,
  setTheme,
  STEP_PROGRESS,
  type OnboardingDraft,
  type OnboardingStep,
} from '../../lib/control-plane/policy-form.js';
import { controlPlaneQuery, patchConfig } from '../../lib/control-plane/queries.js';
import { harnessLabel } from '../../lib/harness-labels.js';
import { DURATION, EASE_EXPO } from '../../lib/motion.js';
import { keys } from '../../lib/state/keys.js';
import { refreshAndRead } from '../../lib/state/policy.js';
import { useAppRun, useRegistry } from '../../lib/state/registry.js';
import { invalidateKeys } from '../../lib/state/runtime.js';
import { formatRuntimeError, refreshInventory } from '../../lib/workspace/runtime-data.js';
import { OnboardingStepTabs } from './OnboardingChrome.js';
import { OnboardingExperienceStep } from './OnboardingExperienceStep.js';
import { OnboardingHarnessesStep } from './OnboardingHarnessesStep.js';
import { OnboardingSkillsStep, type SkillsAttention } from './OnboardingSkillsStep.js';
import { BootSurface, type BootView } from './StartupSurfaces.js';

/** How long a Rescan's result stays on its button. */
const RESCAN_LABEL_MS = 1600;

/** Everything one onboarding pass holds; `null` outside onboarding, so a reset drops all of it. */
interface OnboardingSession {
  readonly step: OnboardingStep;
  readonly draft: OnboardingDraft;
  /** Not yet left Step 1: the curtain still plays its opening glide. */
  readonly firstArrival: boolean;
  readonly saving: boolean;
  readonly retrying: boolean;
  readonly scanning: boolean;
  readonly rescanLabel: string | null;
  readonly rescanError: string | null;
  readonly attention: SkillsAttention | null;
  readonly commitError: string | null;
}

function newSession(snapshot: ControlPlaneSnapshot, theme: AppearanceTheme): OnboardingSession {
  return {
    step: 1,
    draft: onboardingDraft(snapshot, theme),
    firstArrival: true,
    saving: false,
    retrying: false,
    scanning: false,
    rescanLabel: null,
    rescanError: null,
    attention: null,
    commitError: null,
  };
}

function servedTheme(): AppearanceTheme {
  return (
    (typeof document === 'undefined' ? undefined : readDocumentTheme(document.documentElement)) ??
    appearanceSettingsDefaults.theme
  );
}

function rescanResultLabel(newlyDetected: readonly AgentHarness[]): string {
  const copy = onboardingCopy.harnesses;
  if (newlyDetected.length === 0) return copy.rescanUpToDate;
  if (newlyDetected.length === 1) return copy.rescanFoundOne(harnessLabel(newlyDetected[0]!));
  return copy.rescanFoundMany(newlyDetected.length);
}

const isTextEntry = (target: Element | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/**
 * The one startup stage, mounted at a fixed position by `StartupGate` for the whole pre-workspace
 * life of the page: connecting, the environment probe, the three onboarding steps, the
 * provisioning gate, and the exit fade over the workspace. Keeping it mounted is what lets the one
 * `BootSurface` morph between those states instead of swapping screens.
 *
 * It is also the sole owner of the onboarding session. The session starts the first time the gate
 * reports onboarding and drops whenever it stops (except while exiting, when Step 3 stays frozen on
 * screen as the stage fades). Theme flips on Screen 1 repaint the document locally and nothing is
 * written until Launch, which sends one `PATCH /api/v1/config`. A session dropped without saving
 * puts the last saved theme back, so an unsaved preview never leaks onto another surface.
 *
 * Launch holds the gate in onboarding *before* the write: the write re-reads the control plane
 * before it answers, and without the hold the gate could unmount Screen 3 before a partial or
 * failed reconciliation is shown. A fully successful save releases the hold and the gate runs on
 * into the workspace or the provisioning gate.
 */
export function StartupBootStage({
  exiting,
  inOnboarding,
  snapshot,
  blockingView,
  onHoldOnboarding,
  onExitComplete,
}: {
  /** The gate has opened: the workspace is mounted beneath and this stage fades out. */
  exiting: boolean;
  inOnboarding: boolean;
  snapshot: ControlPlaneSnapshot | undefined;
  /** What to show when not onboarding (and not exiting); `null` once the gate is open. */
  blockingView: BootView | null;
  onHoldOnboarding: (held: boolean) => void;
  onExitComplete: () => void;
}) {
  const registry = useRegistry();
  const app = useAppRun();
  const [session, setSession] = useState<OnboardingSession | null>(null);
  const [exitedFromSetup, setExitedFromSetup] = useState(false);
  // The theme `config.yaml` holds: as served, then whatever each commit wrote.
  const committedTheme = useRef<AppearanceTheme | null>(null);
  committedTheme.current ??= servedTheme();
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const rescanTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Derived state, set during render so the first onboarding frame already has its session.
  if (inOnboarding && !exiting && snapshot && session === null) {
    setSession(newSession(snapshot, servedTheme()));
  }
  if (!exiting && exitedFromSetup !== inOnboarding) setExitedFromSetup(inOnboarding);

  // Leaving onboarding without exiting (a blocker, or the provisioning gate after a save) ends the
  // session; an unsaved theme preview goes back to the saved theme.
  useEffect(() => {
    if (inOnboarding || exiting || session === null) return;
    applyDocumentTheme(committedTheme.current ?? servedTheme());
    setSession(null);
  }, [exiting, inOnboarding, session]);

  // Signing out unmounts the stage without a reset; the same rule applies.
  useEffect(
    () => () => {
      if (rescanTimer.current) clearTimeout(rescanTimer.current);
      if (sessionRef.current) applyDocumentTheme(committedTheme.current ?? servedTheme());
    },
    [],
  );

  const theme = session?.draft.theme;
  useEffect(() => {
    if (theme) applyDocumentTheme(theme);
  }, [theme]);

  const update = useCallback((change: (current: OnboardingSession) => OnboardingSession) => {
    setSession((current) => (current ? change(current) : current));
  }, []);

  // Any edit returns Screen 3 to a clean Launch: the annotations describe the save that was, not
  // the draft that now is.
  const edit = useCallback(
    (change: (draft: OnboardingDraft) => OnboardingDraft) => {
      update((current) => {
        const draft = change(current.draft);
        return draft === current.draft
          ? current
          : { ...current, draft, attention: null, commitError: null };
      });
    },
    [update],
  );

  const commitBusy = session !== null && (session.saving || session.retrying);
  const navBusy = commitBusy || (session?.scanning ?? false);
  const enabledCount = session ? countEnabledHarnesses(session.draft) : 0;

  const goTo = useCallback(
    (step: OnboardingStep) => {
      update((current) => ({ ...current, step, firstArrival: current.firstArrival && step === 1 }));
    },
    [update],
  );

  const launch = useCallback(async () => {
    if (!session || !snapshot || navBusy || countEnabledHarnesses(session.draft) === 0) return;
    const input = buildOnboardingPatchInput(snapshot.policyRevision, snapshot, session.draft);
    const wasComplete = snapshot.onboardingComplete;
    onHoldOnboarding(true);
    update((current) => ({ ...current, saving: true, commitError: null }));
    try {
      const output = await app(patchConfig(input));
      committedTheme.current = session.draft.theme;
      const result = output.reconciliation;
      if (result === undefined || result.outcome === 'succeeded') {
        update((current) => ({ ...current, saving: false, attention: null }));
        onHoldOnboarding(false);
        return;
      }
      update((current) => ({
        ...current,
        saving: false,
        attention: { result, superseded: output.disposition === 'superseded' },
      }));
    } catch (caught) {
      // Nothing was committed, so the draft stays as it was. A stale revision refetches the
      // control plane so the next attempt carries the current one.
      if (caught instanceof RuntimeApiError && caught.apiError.code === 'harness_policy_conflict')
        invalidateKeys(registry, [keys.controlPlane]);
      update((current) => ({ ...current, saving: false, commitError: formatRuntimeError(caught) }));
      // A re-edit after an earlier commit keeps the hold: the gate would otherwise open on it.
      if (!wasComplete) onHoldOnboarding(false);
    }
  }, [app, navBusy, onHoldOnboarding, registry, session, snapshot, update]);

  // The config is already committed; a retry re-runs reconciliation through a fresh inventory
  // refresh and reads the new result. It never rewrites config.
  const retry = useCallback(async () => {
    if (!session?.attention || navBusy) return;
    update((current) => ({
      ...current,
      retrying: true,
      commitError: null,
      attention: current.attention && { ...current.attention, superseded: false },
    }));
    try {
      const fresh = await app(
        Effect.andThen(
          Effect.uninterruptible(refreshInventory()),
          refreshAndRead(controlPlaneQuery),
        ),
      );
      const latest = fresh.reconciliation.lastResult;
      if (latest?.outcome === 'succeeded') {
        update((current) => ({ ...current, retrying: false, attention: null }));
        onHoldOnboarding(false);
        return;
      }
      update((current) => ({
        ...current,
        retrying: false,
        attention: latest ? { result: latest, superseded: false } : current.attention,
      }));
    } catch (caught) {
      update((current) => ({
        ...current,
        retrying: false,
        commitError: formatRuntimeError(caught),
      }));
    }
  }, [app, navBusy, onHoldOnboarding, session, update]);

  // Rescan blocks navigation but not the cards: toggles made mid-scan join `touched`, so the merge
  // never overrides them.
  const rescan = useCallback(async () => {
    if (!session || !snapshot || navBusy) return;
    const previous = availabilityMap(snapshot);
    if (rescanTimer.current) clearTimeout(rescanTimer.current);
    update((current) => ({ ...current, scanning: true, rescanLabel: null, rescanError: null }));
    try {
      const fresh = await app(
        Effect.andThen(
          Effect.uninterruptible(refreshInventory()),
          refreshAndRead(controlPlaneQuery),
        ),
      );
      update((current) => {
        const merged = mergeRescanSnapshot(current.draft, previous, fresh);
        return {
          ...current,
          draft: merged.draft,
          scanning: false,
          rescanLabel: rescanResultLabel(merged.newlyDetected),
          ...(merged.changed ? { attention: null, commitError: null } : {}),
        };
      });
      rescanTimer.current = setTimeout(
        () => update((current) => ({ ...current, rescanLabel: null })),
        RESCAN_LABEL_MS,
      );
    } catch (caught) {
      update((current) => ({
        ...current,
        scanning: false,
        rescanError: formatRuntimeError(caught),
      }));
    }
  }, [app, navBusy, session, snapshot, update]);

  const openWorkspace = useCallback(() => {
    if (navBusy) return;
    onHoldOnboarding(false);
  }, [navBusy, onHoldOnboarding]);

  const keyboardActive = inOnboarding && !exiting && session !== null && !commitBusy;
  const step = session?.step;
  const harnesses = snapshot?.harnesses;
  const attentionActive = session?.attention != null;

  useEffect(() => {
    if (!keyboardActive || step === undefined) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (isTextEntry(target)) return;

      // Digits toggle Step 2's cards, in card order; they keep working during a Rescan.
      if (step === 2 && !event.shiftKey && /^[1-9]$/.test(event.key)) {
        const entry = harnesses?.[Number(event.key) - 1];
        if (!entry) return;
        event.preventDefault();
        edit((draft) => setEnabled(draft, entry.harness, !draft.enabled[entry.harness]));
        return;
      }
      // Everything else is navigation, blocked while anything runs.
      if (navBusy) return;
      if (step === 1 && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        if (target?.closest('[data-theme-switch], [data-step-tabs]')) return;
        event.preventDefault();
        const experience: HarnessInterface = event.key === 'ArrowLeft' ? 'gui' : 'terminal';
        edit((draft) => setExperience(draft, experience));
        return;
      }
      if (step === 3 && event.key === ' ' && !attentionActive) {
        // A focused button activates natively on Space; toggling here too would double it.
        if (target?.closest('button, a')) return;
        event.preventDefault();
        edit((draft) => setDocsIntent(draft, draft.docsIntent === 'yes' ? 'no' : 'yes'));
        return;
      }
      if (event.key === 'Enter') {
        // Under attention, Retry and Open workspace are the explicit actions.
        if (step === 3 && attentionActive) return;
        // A focused action button activates natively; a focused card would re-toggle.
        if (target?.closest('button:not([data-onboarding-toggle]), a')) return;
        event.preventDefault();
        if (step === 1) goTo(2);
        else if (enabledCount === 0) return;
        else if (step === 2) goTo(3);
        else void launch();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [attentionActive, edit, enabledCount, goTo, harnesses, keyboardActive, launch, navBusy, step]);

  const setupView = (frozen: boolean): BootView | null => {
    if (!session || !snapshot) return null;
    const { draft } = session;
    const nav = frozen || navBusy;
    let body: ReactNode;
    if (session.step === 1) {
      body = (
        <OnboardingExperienceStep
          theme={draft.theme}
          experience={draft.experience}
          fromBoot={session.firstArrival}
          navDisabled={nav}
          onTheme={(next) => edit((current) => setTheme(current, next))}
          onExperience={(next) => edit((current) => setExperience(current, next))}
          onContinue={() => goTo(2)}
        />
      );
    } else if (session.step === 2) {
      body = (
        <OnboardingHarnessesStep
          harnesses={snapshot.harnesses}
          enabled={draft.enabled}
          experience={draft.experience}
          enabledCount={enabledCount}
          rescan={{
            scanning: session.scanning,
            label: session.rescanLabel,
            error: session.rescanError,
          }}
          navDisabled={nav}
          cardsDisabled={frozen || commitBusy}
          onToggle={(harness) =>
            edit((current) => setEnabled(current, harness, !current.enabled[harness]))
          }
          onRescan={() => void rescan()}
          onBack={() => goTo(1)}
          onContinue={() => goTo(3)}
        />
      );
    } else {
      body = (
        <OnboardingSkillsStep
          docsIntent={draft.docsIntent}
          enabledCount={enabledCount}
          attention={session.attention}
          commitError={session.commitError}
          // Frozen during the exit, the Launch button keeps its in-flight label.
          saving={frozen || session.saving}
          retrying={session.retrying}
          navDisabled={nav}
          docsDisabled={frozen || commitBusy}
          onToggleDocs={() =>
            edit((current) => setDocsIntent(current, current.docsIntent === 'yes' ? 'no' : 'yes'))
          }
          onBack={() => goTo(2)}
          onLaunch={() => void launch()}
          onRetry={() => void retry()}
          onOpenWorkspace={openWorkspace}
        />
      );
    }
    return {
      kind: 'setup',
      // The exit fills the track from Step 3's beat to complete as the stage fades.
      progress: frozen ? 100 : STEP_PROGRESS[session.step],
      live: !frozen && (session.saving || session.retrying || session.scanning),
      experience: draft.experience,
      headerSlot: (
        <OnboardingStepTabs
          step={session.step}
          experience={draft.experience}
          enabledCount={enabledCount}
          docsCount={draft.docsIntent === 'yes' ? 1 : 0}
          disabled={nav}
          onStep={goTo}
        />
      ),
      stepKey: String(session.step),
      children: (
        <div className="ob-body" inert={frozen || commitBusy}>
          {body}
        </div>
      ),
    };
  };

  let view: BootView;
  if (exiting) {
    view = (exitedFromSetup ? setupView(true) : null) ?? { kind: 'opening' };
  } else if (inOnboarding) {
    // `null` only for the one render before the derived session lands.
    view = setupView(false) ?? { kind: 'connecting' };
  } else {
    view = blockingView ?? { kind: 'opening' };
  }

  return (
    // The one-time exit: the completed track holds a beat, then the whole stage eases out at room
    // scale while the workspace fades in beneath. While exiting it never intercepts input.
    <motion.div
      className={exiting ? 'pointer-events-none fixed inset-0 z-50' : 'fixed inset-0 z-50'}
      initial={{ opacity: 1, scale: 1 }}
      animate={exiting ? { opacity: 0, scale: 0.985 } : { opacity: 1, scale: 1 }}
      transition={
        exiting ? { delay: 0.3, duration: DURATION.room, ease: EASE_EXPO } : { duration: 0 }
      }
      onAnimationComplete={() => {
        if (exiting) onExitComplete();
      }}
    >
      <BootSurface view={view} />
    </motion.div>
  );
}
