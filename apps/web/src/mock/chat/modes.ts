// Throwaway approval-mode model for /__mock/chat (Issue #108), following T3 Code and Orca: one small
// normalised vocabulary, a fixed table per harness driver, Plan as its own axis, unavailable modes listed
// but disabled with the reason, and a pick that shows when it will take effect.
import { useCallback, useEffect, useReducer, useRef } from 'react';

import type { ApprovalModeTone } from './fixtures.js';
import type { Attention } from './scenario.js';

export type HarnessId = 'claude' | 'codex' | 'antigravity';
export type ModeId = 'ask' | 'auto-edit' | 'auto' | 'bypass';
/** now: live (Claude `setPermissionMode`, ACP `set_config_option`); next-turn: Codex `turn/start` overrides; relaunch: agy restarts with a launch flag once idle. */
export type ApplyTiming = 'now' | 'next-turn' | 'relaunch';

export interface ModeOption {
  readonly id: ModeId;
  readonly label: string;
  readonly desc: string;
  readonly tone: ApprovalModeTone;
  readonly apply: ApplyTiming;
}

export interface HarnessModes {
  readonly id: HarnessId;
  readonly name: string;
  readonly title: string;
  /** The mode the harness itself starts in; Isagi applies none unless config.yaml names one. */
  readonly harnessDefault: ModeId;
  readonly modes: readonly ModeOption[];
  readonly planApply: ApplyTiming;
}

export const HARNESS_MODES: Readonly<Record<HarnessId, HarnessModes>> = {
  claude: {
    id: 'claude',
    name: 'Claude',
    title: 'claude · isagi/chat-ui',
    harnessDefault: 'ask',
    planApply: 'now',
    modes: [
      { id: 'ask', label: 'Ask', desc: 'Asks before risky tool use', tone: 'safe', apply: 'now' },
      {
        id: 'auto-edit',
        label: 'Auto-edit',
        desc: 'File edits run without asking; other tools ask',
        tone: 'caution',
        apply: 'now',
      },
      {
        id: 'auto',
        label: 'Auto',
        desc: 'A classifier approves or denies each action',
        tone: 'caution',
        apply: 'now',
      },
      {
        id: 'bypass',
        label: 'Bypass',
        desc: 'Skips every permission check',
        tone: 'danger',
        apply: 'now',
      },
    ],
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    title: 'codex · isagi/chat-ui',
    harnessDefault: 'auto',
    planApply: 'next-turn',
    modes: [
      {
        id: 'ask',
        label: 'Ask',
        desc: 'Read-only sandbox; asks before anything else',
        tone: 'safe',
        apply: 'next-turn',
      },
      {
        id: 'auto',
        label: 'Auto',
        desc: 'Edits the workspace; a reviewer approves escalations',
        tone: 'caution',
        apply: 'next-turn',
      },
      {
        id: 'bypass',
        label: 'Full access',
        desc: 'Never asks; can edit any file and use the network',
        tone: 'danger',
        apply: 'next-turn',
      },
    ],
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    title: 'antigravity · isagi/chat-ui',
    harnessDefault: 'ask',
    planApply: 'now',
    modes: [
      {
        id: 'ask',
        label: 'Ask',
        desc: 'Asks before edits and commands, per your toolPermission',
        tone: 'safe',
        apply: 'now',
      },
      {
        id: 'auto-edit',
        label: 'Auto-edit',
        desc: 'Approves file edits in the workspace without asking',
        tone: 'caution',
        apply: 'now',
      },
      {
        id: 'auto',
        label: 'Auto',
        desc: 'Approves edits and safe commands; asks before irreversible ones',
        tone: 'caution',
        apply: 'now',
      },
      {
        id: 'bypass',
        label: 'Bypass',
        desc: 'Skips every permission check; agy relaunches to apply it',
        tone: 'danger',
        apply: 'relaunch',
      },
    ],
  },
};

export const CLAUDE_BYPASS_REFUSAL = 'Turned off by permissions.disableBypassPermissionsMode';

export interface ModesState {
  /** What the harness last reported it is running in. */
  readonly effective: ModeId;
  /** The user's pick, waiting for its apply point. */
  readonly pending: { readonly id: ModeId; readonly apply: Exclude<ApplyTiming, 'now'> } | null;
  readonly relaunching: boolean;
  readonly plan: boolean;
  readonly planPending: boolean | null;
  /** Modes the harness refused this session, with its reason; listed but disabled. */
  readonly refused: Readonly<Partial<Record<ModeId, string>>>;
  /** Bumps on every applied change so the pill can replay its settle. */
  readonly pulse: number;
}

type ModesAction =
  | { readonly type: 'apply'; readonly id: ModeId }
  | { readonly type: 'pend'; readonly id: ModeId; readonly apply: Exclude<ApplyTiming, 'now'> }
  | { readonly type: 'cancelPending' }
  | { readonly type: 'relaunching' }
  | {
      readonly type: 'refuse';
      readonly id: ModeId;
      readonly reason: string;
      readonly fallback: ModeId;
    }
  | { readonly type: 'plan'; readonly on: boolean }
  | { readonly type: 'planPend'; readonly on: boolean }
  | { readonly type: 'reset'; readonly harness: HarnessModes };

function initial(harness: HarnessModes): ModesState {
  return {
    effective: harness.harnessDefault,
    pending: null,
    relaunching: false,
    plan: false,
    planPending: null,
    refused: {},
    pulse: 0,
  };
}

function reducer(state: ModesState, action: ModesAction): ModesState {
  switch (action.type) {
    case 'apply':
      return {
        ...state,
        effective: action.id,
        pending: null,
        relaunching: false,
        pulse: state.pulse + 1,
      };
    case 'pend':
      return { ...state, pending: { id: action.id, apply: action.apply }, pulse: state.pulse + 1 };
    case 'cancelPending':
      return { ...state, pending: null, pulse: state.pulse + 1 };
    case 'relaunching':
      return { ...state, relaunching: true };
    case 'refuse':
      return {
        ...state,
        effective: action.fallback,
        pending: null,
        refused: { ...state.refused, [action.id]: action.reason },
        pulse: state.pulse + 1,
      };
    case 'plan':
      return { ...state, plan: action.on, planPending: null };
    case 'planPend':
      return { ...state, planPending: action.on };
    case 'reset':
      return initial(action.harness);
  }
}

export type ModeNotice = { readonly tone: 'info' | 'warn'; readonly text: string };

/**
 * Drives one pane's approval mode. Picks apply on the harness's own schedule: live for Claude and most
 * agy modes, at the next `turn/start` for Codex, and through an idle relaunch for agy Bypass.
 */
export function useApprovalModes({
  harness,
  attention,
  bypassRefused,
  onNotice,
}: {
  readonly harness: HarnessModes;
  readonly attention: Attention;
  readonly bypassRefused: boolean;
  readonly onNotice: (notice: ModeNotice) => void;
}) {
  const [state, dispatch] = useReducer(reducer, harness, initial);
  const notice = useRef(onNotice);
  notice.current = onNotice;
  const relaunchTimer = useRef<number | null>(null);

  useEffect(() => dispatch({ type: 'reset', harness }), [harness]);
  useEffect(
    () => () => {
      if (relaunchTimer.current) window.clearTimeout(relaunchTimer.current);
    },
    [],
  );

  const labelOf = useCallback(
    (id: ModeId) => harness.modes.find((mode) => mode.id === id)?.label ?? id,
    [harness],
  );

  const relaunchInto = useCallback(
    (id: ModeId) => {
      dispatch({ type: 'relaunching' });
      relaunchTimer.current = window.setTimeout(() => {
        dispatch({ type: 'apply', id });
        notice.current({
          tone: 'info',
          text: `Relaunched ${harness.name} in ${labelOf(id)} · conversation resumed`,
        });
      }, 1400);
    },
    [harness, labelOf],
  );

  const applyLive = useCallback(
    (id: ModeId) => {
      if (harness.id === 'claude' && id === 'bypass' && bypassRefused) {
        const fallback: ModeId = 'auto';
        dispatch({ type: 'refuse', id, reason: CLAUDE_BYPASS_REFUSAL, fallback });
        notice.current({
          tone: 'warn',
          text: `Claude refused Bypass (permissions.disableBypassPermissionsMode is set). Running in ${labelOf(fallback)}.`,
        });
        return;
      }
      dispatch({ type: 'apply', id });
    },
    [harness, bypassRefused, labelOf],
  );

  const pick = useCallback(
    (id: ModeId) => {
      const option = harness.modes.find((mode) => mode.id === id);
      if (!option || state.refused[id]) return;
      if (id === state.effective) {
        if (state.pending) dispatch({ type: 'cancelPending' });
        return;
      }
      if (option.apply === 'now') applyLive(id);
      else if (option.apply === 'relaunch' && attention === 'idle') relaunchInto(id);
      else dispatch({ type: 'pend', id, apply: option.apply });
    },
    [harness, state.refused, state.effective, state.pending, attention, applyLive, relaunchInto],
  );

  const setPlan = useCallback(
    (on: boolean) => {
      if (harness.planApply === 'now') dispatch({ type: 'plan', on });
      else dispatch({ type: on === state.plan ? 'plan' : 'planPend', on });
    },
    [harness, state.plan],
  );

  /** Approving a plan leaves Plan and builds in the chosen mode, immediately. */
  const approvePlan = useCallback(
    (id: ModeId) => {
      dispatch({ type: 'plan', on: false });
      if (id !== state.effective) applyLive(id);
    },
    [state.effective, applyLive],
  );

  // Codex picks land when the next turn starts; agy relaunches once the current turn is over.
  const previous = useRef(attention);
  useEffect(() => {
    const was = previous.current;
    previous.current = attention;
    if (was === 'idle' && attention === 'working') {
      if (state.pending?.apply === 'next-turn') dispatch({ type: 'apply', id: state.pending.id });
      if (state.planPending !== null) dispatch({ type: 'plan', on: state.planPending });
    }
    if (was !== 'idle' && attention === 'idle' && state.pending?.apply === 'relaunch') {
      relaunchInto(state.pending.id);
    }
  }, [attention, state.pending, state.planPending, relaunchInto]);

  /** The agent proposed a plan, so the pane is in Plan by definition (the mock's shortcut into review). */
  const enterPlan = useCallback(() => dispatch({ type: 'plan', on: true }), []);

  return { state, pick, setPlan, approvePlan, enterPlan, labelOf };
}

export type ApprovalModes = ReturnType<typeof useApprovalModes>;

export function applyHint(apply: ApplyTiming): string {
  return apply === 'now'
    ? 'applies now'
    : apply === 'next-turn'
      ? 'next turn'
      : 'relaunches when idle';
}

export function pendingHint(apply: Exclude<ApplyTiming, 'now'>, attention: Attention): string {
  if (apply === 'next-turn') return 'applies next turn';
  return attention === 'idle' ? 'relaunching…' : 'after this turn · relaunch';
}

export type Lifecycle = 'live' | 'opening' | 'faulted' | 'reconnecting' | 'restored';

export const LIFECYCLE_STATUS: Record<
  'opening' | 'relaunching' | 'reconnecting' | 'faulted',
  string
> = {
  opening: 'Starting…',
  relaunching: 'Relaunching…',
  reconnecting: 'Reconnecting…',
  faulted: 'Stopped unexpectedly',
};
