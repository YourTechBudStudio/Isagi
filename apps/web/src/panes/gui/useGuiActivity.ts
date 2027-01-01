import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import type { ArtifactDescriptorWire, SpawnRecordWire, SwarmWire } from '@isagi/shared/contracts';

import type { ChatSession } from '../../lib/chat/reducer.js';
import { isEditableEventTarget } from '../../lib/shortcuts/editable.js';
import { useShortcut } from '../../lib/shortcuts/index.js';
import { useRegistry } from '../../lib/state/registry.js';
import { focusProgrammatically, paneFocusAllowed } from '../../lib/workspace/activation.js';
import type { PlanReaderMode } from './PlanReader.js';
import { buildModeOption, composerIn } from './shelf-model.js';
import type { InteractionAnswer } from './useInteractionAnswer.js';

type PlanReaderOpen = { readonly source: 'review' | 'approved'; readonly at: string | null };

export type OverviewPreference = 'auto' | 'open' | 'closed';

/**
 * Flat discriminated union for whatever is currently shown in `RightSidebar`.
 */
export type SidebarTarget =
  | { readonly kind: 'subagent'; readonly spawn: SpawnRecordWire }
  | { readonly kind: 'shell'; readonly spawn: SpawnRecordWire }
  | { readonly kind: 'workflow'; readonly spawn: SpawnRecordWire }
  | { readonly kind: 'swarm'; readonly swarm: SwarmWire; readonly agentId: string | null }
  | {
      readonly kind: 'artifact';
      readonly artifact: ArtifactDescriptorWire;
      readonly fragment: string | null;
    };

/**
 * What the user picked for the sidebar. A spawn is named by id and resolved against the live list,
 * so it closes when the spawn goes; an artifact carries its descriptor, so it opens at once, before
 * the runtime's Overview list confirms it, and stays open across a new native session. The swarm is
 * the session's only one; `agentId` is the conversation id of the agent whose log is open.
 */
export type SidebarSelection =
  | { readonly kind: 'spawn'; readonly spawnId: string }
  | { readonly kind: 'swarm'; readonly agentId: string | null }
  | {
      readonly kind: 'artifact';
      readonly artifact: ArtifactDescriptorWire;
      readonly fragment: string | null;
    };

/** The spawn id the sidebar shows, for highlighting spawn rows. */
export function activeSpawnId(target: SidebarTarget | null): string | null {
  return target !== null && 'spawn' in target ? target.spawn.id : null;
}

/** The artifact key the sidebar shows, for highlighting chips and Overview rows. */
export function activeArtifactKey(target: SidebarTarget | null): string | null {
  return target?.kind === 'artifact' ? target.artifact.key : null;
}

export function sidebarTargetForSpawn(spawn: SpawnRecordWire): SidebarTarget {
  switch (spawn.kind) {
    case 'subagent':
      return { kind: 'subagent', spawn };
    case 'shell':
      return { kind: 'shell', spawn };
    case 'workflow':
      return { kind: 'workflow', spawn };
  }
}

export function resolveSidebarTarget(
  spawns: readonly SpawnRecordWire[],
  selection: SidebarSelection | null,
  swarm: SwarmWire | null = null,
): SidebarTarget | null {
  if (selection === null) return null;
  if (selection.kind === 'artifact') return selection;
  if (selection.kind === 'swarm') {
    if (swarm === null) return null;
    // An agent that is gone falls back to the panel it was opened from.
    const known = swarm.members.some((member) => member.conversationId === selection.agentId);
    return { kind: 'swarm', swarm, agentId: known ? selection.agentId : null };
  }
  const spawn = spawns.find((item) => item.id === selection.spawnId);
  return spawn !== undefined ? sidebarTargetForSpawn(spawn) : null;
}

/**
 * The sidebar after an artifact is opened. A link names a place in the page (`null` for its start), so another place in
 * the same artifact is another page. A chip or Overview row passes no `fragment`, and leaves a page that already shows
 * its artifact where it is.
 */
export function selectionForArtifact(
  current: SidebarSelection | null,
  artifact: ArtifactDescriptorWire,
  fragment: string | null | undefined,
): SidebarSelection {
  if (
    current?.kind === 'artifact' &&
    current.artifact.key === artifact.key &&
    (fragment === undefined || fragment === current.fragment)
  ) {
    return current;
  }
  return { kind: 'artifact', artifact, fragment: fragment ?? null };
}

/** What Escape leaves in the sidebar: an agent's log goes back to the swarm, anything else closes. */
export function selectionAfterEscape(target: SidebarTarget): SidebarSelection | null {
  return target.kind === 'swarm' && target.agentId !== null
    ? { kind: 'swarm', agentId: null }
    : null;
}

export function isOverviewOpen(
  preference: OverviewPreference,
  overviewFits: boolean,
  hasActiveTarget: boolean,
): boolean {
  return preference === 'open'
    ? true
    : preference === 'closed'
      ? false
      : overviewFits && !hasActiveTarget;
}

export function nextOverviewPreferenceOnToggle(
  open: boolean,
  overviewFits: boolean,
  hasActiveTarget: boolean,
): OverviewPreference {
  if (open) {
    return overviewFits && !hasActiveTarget ? 'auto' : 'open';
  }
  return overviewFits && !hasActiveTarget ? 'closed' : 'auto';
}

export function nextOverviewPreferenceOnSidebarOpen(
  current: OverviewPreference,
): OverviewPreference {
  return current === 'open' ? 'auto' : current;
}

export interface GuiActivity {
  readonly overviewOpen: boolean;
  readonly setOverviewOpen: (open: boolean) => void;
  readonly activeTarget: SidebarTarget | null;
  readonly openSpawn: (spawnId: string) => void;
  readonly openArtifact: (artifact: ArtifactDescriptorWire, fragment?: string | null) => void;
  /** Opens the swarm panel, or one agent's log over it. */
  readonly openSwarm: (agentId: string | null) => void;
  readonly closeSidebar: () => void;
  /** The next Escape would interrupt the turn, so a hint may say so. */
  readonly escInterrupts: boolean;
  readonly reader: {
    readonly open: boolean;
    readonly at: string | null;
    readonly plan: { readonly title: string; readonly markdown: string } | null;
    readonly mode: PlanReaderMode | null;
  };
  readonly openPlan: (at: string | null) => void;
  readonly openApprovedPlan: () => void;
  readonly closePlan: () => void;
  /** Programmatic focus return to the composer (closing chrome/popovers); suppressed on phone. */
  readonly focusComposer: () => void;
  /** User-tap focus into the composer (`Request changes`), always allowed. */
  readonly focusComposerForInput: () => void;
}

/**
 * The pane-local view state around the chat: which target the sidebar shows, whether the Overview
 * is open, and the plan reader. None of it is session state, so none of it reaches the runtime;
 * the session only decides what is there to show.
 */
export function useGuiActivity({
  answer,
  chatSession,
  narrow,
  overviewFits,
  focused,
  paneRef,
  peekDismissible,
  popoverOpen,
  onDismissPeek,
  onInterrupt,
}: {
  /** The active interaction's one answer state, shared with the shelf. */
  readonly answer: InteractionAnswer;
  readonly chatSession: ChatSession | null;
  readonly narrow: boolean;
  /** True when the pane is wide enough for Overview to sit in the right gutter clear of chat text. */
  readonly overviewFits: boolean;
  readonly focused: boolean;
  readonly paneRef: RefObject<HTMLElement | null>;
  /** The peek is open, in front, and showing something Escape can close. */
  readonly peekDismissible: boolean;
  /** A composer popover is open and takes the next Escape itself. */
  readonly popoverOpen: boolean;
  readonly onDismissPeek: () => void;
  readonly onInterrupt: () => void;
}): GuiActivity {
  const spawns = chatSession?.spawns ?? [];
  // 'auto': open by default whenever the pane has a clear right gutter (`overviewFits`) and the
  // sidebar is closed; hidden on smaller/split panes so Overview never floats over the text.
  const [overviewPreference, setOverviewPreference] = useState<OverviewPreference>('auto');
  const [selection, setSelection] = useState<SidebarSelection | null>(null);
  const swarm = chatSession?.swarm ?? null;
  const activeTarget = resolveSidebarTarget(spawns, selection, swarm);
  const hasActiveTarget = activeTarget !== null;

  const overviewOpen = isOverviewOpen(overviewPreference, overviewFits, hasActiveTarget);

  // Store an override only when the requested state differs from what `'auto'` shows here.
  const setOverviewOpen = useCallback(
    (open: boolean) => {
      setOverviewPreference(nextOverviewPreferenceOnToggle(open, overviewFits, hasActiveTarget));
    },
    [overviewFits, hasActiveTarget],
  );

  // Shrinking out of the clear-gutter breakpoint (e.g. entering split-screen) or into narrow mode
  // collapses a manually opened Overview so it never lands on top of the transcript.
  const prevOverviewFits = useRef(overviewFits);
  useEffect(() => {
    const shrunkOutOfGutter = prevOverviewFits.current && !overviewFits;
    prevOverviewFits.current = overviewFits;
    if (shrunkOutOfGutter || narrow) {
      setOverviewPreference((current) => (current === 'open' ? 'auto' : current));
    }
  }, [overviewFits, narrow]);

  // Opening a sidebar target closes the Overview: in overlay mode the sheet covers it; in inline
  // mode the sidebar takes the right edge the popover sits on.
  const openSpawn = useCallback((spawnId: string) => {
    setSelection({ kind: 'spawn', spawnId });
    setOverviewPreference(nextOverviewPreferenceOnSidebarOpen);
  }, []);
  const openArtifact = useCallback((artifact: ArtifactDescriptorWire, fragment?: string | null) => {
    setSelection((current) => selectionForArtifact(current, artifact, fragment));
    setOverviewPreference(nextOverviewPreferenceOnSidebarOpen);
  }, []);
  const openSwarm = useCallback((agentId: string | null) => {
    setSelection({ kind: 'swarm', agentId });
    setOverviewPreference(nextOverviewPreferenceOnSidebarOpen);
  }, []);
  const closeSidebar = useCallback(() => setSelection(null), []);

  // Every session has its own swarm, so a selection must not outlive one and open the next. No
  // session counts too: `/resume` clears the chat before the next session arrives with its swarm.
  const swarmGone = swarm === null;
  useEffect(() => {
    if (swarmGone) setSelection((current) => (current?.kind === 'swarm' ? null : current));
  }, [swarmGone]);

  const registry = useRegistry();
  const [readerOpen, setReaderOpen] = useState<PlanReaderOpen | null>(null);
  const interaction = chatSession?.activeInteraction ?? null;
  const planInteraction = interaction?.kind === 'plan' ? interaction : null;
  const approvedPlan = chatSession?.approvedPlan ?? null;
  const planRequestId = planInteraction?.requestId ?? null;
  useEffect(() => {
    // A reader opened for review closes once that review is over.
    if (planRequestId === null) {
      setReaderOpen((current) => (current?.source === 'review' ? null : current));
    }
  }, [planRequestId]);
  // A new native session drops the approved plan, and the read-only reader with it.
  useEffect(() => {
    if (approvedPlan === null) {
      setReaderOpen((current) => (current?.source === 'approved' ? null : current));
    }
  }, [approvedPlan]);

  // The reader and the shelf answer through the same state, so one request gets one answer.
  const planAnswer =
    answer.requestId !== null && answer.requestId === planRequestId ? answer : null;

  const reviewing = readerOpen?.source === 'review' && planInteraction !== null;
  const readingApproved =
    readerOpen?.source === 'approved' && approvedPlan !== null && planInteraction === null;
  const capabilities = chatSession?.capabilities ?? null;
  const mode: PlanReaderMode | null =
    reviewing && capabilities !== null
      ? {
          kind: 'review',
          modes: planInteraction.buildModes.map((id) => buildModeOption(capabilities, id)),
          pending: planAnswer?.pending ?? false,
          error: planAnswer?.error ?? null,
          onBuild: (index) => {
            const buildMode = planInteraction.buildModes[index];
            if (buildMode !== undefined) {
              planAnswer?.respond({ kind: 'plan', decision: 'build', buildMode });
            }
          },
          onRevise: (feedback) =>
            planAnswer?.respond({ kind: 'plan', decision: 'revise', feedback }),
        }
      : readingApproved && capabilities !== null
        ? {
            kind: 'approved',
            modeLabel: buildModeOption(capabilities, approvedPlan.buildMode).label,
            version: approvedPlan.version,
          }
        : null;
  const plan = reviewing ? planInteraction.plan : readingApproved ? approvedPlan : null;

  const canInterrupt =
    chatSession !== null &&
    chatSession.busy &&
    chatSession.capabilities.supportsInterrupt &&
    chatSession.activeInteraction === null;
  const overviewBlocksInterrupt = overviewOpen && !overviewFits;

  // Escape-to-dismiss for local overlays (peek, sidebar, then Overview) belongs to this component
  // (ADR 0003); interrupting a busy turn is an app shortcut in `lib/shortcuts/keymap.ts`. When
  // Overview sits open by default in the right gutter (`overviewFits`), Escape interrupts a busy
  // turn directly instead of hiding the margin panel first.
  useEffect(() => {
    if (!focused || (!peekDismissible && activeTarget === null && !overviewOpen)) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !paneFocusAllowed(registry)) return;
      if (peekDismissible) {
        onDismissPeek();
        event.preventDefault();
      } else if (activeTarget !== null) {
        setSelection(selectionAfterEscape(activeTarget));
        event.preventDefault();
      } else if (overviewOpen && (!overviewFits || !canInterrupt)) {
        setOverviewOpen(false);
        event.preventDefault();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [
    focused,
    peekDismissible,
    onDismissPeek,
    activeTarget,
    overviewOpen,
    overviewFits,
    canInterrupt,
    setOverviewOpen,
    registry,
  ]);

  const escReachesInterrupt =
    focused && canInterrupt && !peekDismissible && !hasActiveTarget && !overviewBlocksInterrupt;

  useShortcut('interrupt-active-chat', {
    enabled: (event) =>
      escReachesInterrupt &&
      paneFocusAllowed(registry) &&
      (!isEditableEventTarget(event.target) || event.target === composerIn(paneRef.current)),
    run: () => onInterrupt(),
  });

  const focusComposer = useCallback(() => {
    focusProgrammatically(registry, composerIn(paneRef.current));
  }, [paneRef, registry]);

  const focusComposerForInput = useCallback(() => {
    composerIn(paneRef.current)?.focus();
  }, [paneRef]);

  return {
    overviewOpen,
    setOverviewOpen,
    activeTarget,
    openSpawn,
    openArtifact,
    openSwarm,
    closeSidebar,
    escInterrupts: escReachesInterrupt && !popoverOpen,
    reader: { open: mode !== null && plan !== null, at: readerOpen?.at ?? null, plan, mode },
    openPlan: (at) => setReaderOpen({ source: 'review', at }),
    openApprovedPlan: () => setReaderOpen({ source: 'approved', at: null }),
    closePlan: () => setReaderOpen(null),
    focusComposer,
    focusComposerForInput,
  };
}
